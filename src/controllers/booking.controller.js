import db from "../config/db.js";
import { sendMail } from "../services/mailer.js";


const RACK_TIMEZONE = "Asia/Kolkata";

function parseIstDateTime(value) {
  if (!value) return null;

  const text = String(value)
    .replace(" ", "T")
    .replace("Z", "");

  return new Date(`${text}+05:30`);
}

function formatBookingTime(value, timeZone) {
  const date = parseIstDateTime(value);

  if (!date || Number.isNaN(date.getTime())) {
    return "";
  }

  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
}

const DC_LAB_RACK_MAP = {
  ACI: "1",
  NDFC: "2",
  UCS: "3",
};
// router.get("/available-slots", requireAuth, getAvailableSlots);
/* =========================
   HELPERS
========================= */
// async function getUserCredits(userId) {
//   const [[r]] = await db.execute(
//     "SELECT COALESCE(SUM(delta),0) AS credits FROM credit_ledger WHERE userId=?",
//     [userId]
//   );
//   return Number(r.credits || 0);
// }
async function getUserCredits(userId) {
  const [rows] = await db.execute(
    `
    SELECT COALESCE(SUM(remainingCredits),0) as total
    FROM credit_packages
    WHERE userId = ?
    AND expiryDate > NOW()
    `,
    [userId]
  );

  return rows[0].total || 0;
}
/* =========================
   MY CREDITS
========================= */
export async function myCredits(req, res) {
  try {
    const credits = await getUserCredits(req.user.id);
    return res.json({ credits });
  } catch (err) {
    console.error("myCredits error:", err);
    return res.status(500).json({
      message: "Unable to load your credit balance.",
    });
  }
}
/* =========================
   MY BOOKINGS
========================= */
export async function listMyBookings(req, res) {
  try {
    const [rows] = await db.execute(
      "SELECT * FROM bookings WHERE userId=? ORDER BY startTime DESC",
      [req.user.id]
    );
    return res.json(rows);
  } catch (err) {
    console.error("listMyBookings error:", err);
    return res.status(500).json({
      message: "Unable to load your bookings.",
    });
  }
}
/* =========================
   CREATE BOOKING (PRODUCTION SAFE)
========================= */
export async function createBooking(req, res) {
  const conn = await db.getConnection();

  try {
    const userId = req.user.id;
 const {
  vendor,
  course,
  rack,
  labTopic,
  startISO,
  lengthMinutes,
  phone,
  timeZone,
} = req.body;

const isDataCenter = course === "dc-scheduler";
const isSecurity = course === "security-scheduler";

const normalizedLabTopic =
  isDataCenter || isSecurity
    ? String(labTopic || "").trim().toUpperCase()
    : null;

let effectiveRack = rack;

if (isDataCenter) {
  if (!normalizedLabTopic || !DC_LAB_RACK_MAP[normalizedLabTopic]) {
    return res.status(400).json({
      code: "INVALID_LAB",
      message: "Please select a valid Data Center lab.",
    });
  }

  effectiveRack = DC_LAB_RACK_MAP[normalizedLabTopic];
}

if (isSecurity) {
  if (!["SECURITY_EXAM", "ISE"].includes(normalizedLabTopic)) {
    return res.status(400).json({
      code: "INVALID_SECURITY_LAB",
      message: "Please select a valid CCIE Security lab.",
    });
  }

  if (normalizedLabTopic === "ISE") {
    effectiveRack = "1";
  }
}

    // =========================
    // VALIDATION
    // =========================
   if (!vendor || !course || !effectiveRack || !startISO || !lengthMinutes) {
      return res.status(400).json({
        code: "INVALID_INPUT",
        message: "Please complete all required booking details."
      });
    }

    const [[courseRow]] = await conn.execute(
      `SELECT id 
       FROM courses 
       WHERE slug=? AND vendor=? AND status='active'`,
      [course, vendor]
    );

    if (!courseRow) {
      return res.status(400).json({
        code: "COURSE_UNAVAILABLE",
        message: "The selected lab is currently unavailable."
      });
    }


    // =========================
// COURSE AUTHORIZATION
// =========================

const [allowedCourses] = await conn.execute(
  `
  SELECT 1
  FROM user_courses
  WHERE userId = ?
  AND courseId = ?
  LIMIT 1
  `,
  [
    userId,
    courseRow.id
  ]
);

if (allowedCourses.length === 0) {

  return res.status(403).json({
    code: "COURSE_NOT_ASSIGNED",
    message:
      "You are not authorized to book this lab. Please contact the administrator."
  });

}
    // =========================   
    // FIXED SLAB PRICING POLICY
    // =========================
   const PRICING_RULES = {
  120: 20, // 2 hours - ISE
  180: 30, // 3 hours
  240: 30, // 4 hours
  480: 60  // 8 hours
};

    const creditsNeeded = PRICING_RULES[lengthMinutes];
    if (!creditsNeeded) {
      return res.status(400).json({
        code: "INVALID_DURATION",
        message: "Invalid booking duration selected."
      });
    }

    // =========================
// SECURITY FIXED DURATION RULES
// =========================

if (isSecurity && normalizedLabTopic === "SECURITY_EXAM") {
  if (Number(lengthMinutes) !== 240) {
    return res.status(400).json({
      code: "INVALID_SECURITY_DURATION",
      message: "CCIE Security Exam Lab bookings must be exactly 4 hours."
    });
  }
}

if (isSecurity && normalizedLabTopic === "ISE") {
  if (Number(lengthMinutes) !== 120) {
    return res.status(400).json({
      code: "INVALID_ISE_DURATION",
      message: "ISE Lab bookings must be exactly 2 hours."
    });
  }
}


    const availableCredits = await getUserCredits(userId);
    if (availableCredits < creditsNeeded) {
      return res.status(402).json({
        code: "INSUFFICIENT_CREDITS",
        required: creditsNeeded,
        available: availableCredits,
        message: `You need ${creditsNeeded} credits but only ${availableCredits} are available.`
      });
    }

    // const start = new Date(startISO);
    // const end = new Date(start.getTime() + lengthMinutes * 60000);

// =========================
// 36 HOUR ADVANCE RULE
// =========================

// =========================
// ADVANCE BOOKING RULE
// Security / ISE = 24 hours
// Other courses = 36 hours
// =========================

const startDate = new Date(startISO);

const advanceBookingHours =
  isSecurity ? 24 : 36;

const minimumBookingTime = new Date(
  Date.now() +
  (advanceBookingHours * 60 * 60 * 1000)
);

if (startDate < minimumBookingTime) {
  return res.status(400).json({
    code: "ADVANCE_BOOKING_REQUIRED",
    message:
      `Bookings must be scheduled at least ${advanceBookingHours} hours in advance.`
  });
}

// =========================
// SECURITY FIXED START TIMES
// =========================

if (isSecurity) {
  const bookingStart = new Date(startISO);

  const startHour = bookingStart.getHours();
  const startMinute = bookingStart.getMinutes();
  const startSecond = bookingStart.getSeconds();

  // Security fixed slots must start exactly on the hour
  if (startMinute !== 0 || startSecond !== 0) {
    return res.status(400).json({
      code: "INVALID_SECURITY_SLOT",
      message: "Please select a valid fixed Security lab time slot."
    });
  }

  // CCIE Security Exam Lab:
  // 12am, 4am, 8am, 12pm, 4pm, 8pm
  if (normalizedLabTopic === "SECURITY_EXAM") {
    const allowedStartHours = [0, 4, 8, 12, 16, 20];

    if (!allowedStartHours.includes(startHour)) {
      return res.status(400).json({
        code: "INVALID_SECURITY_SLOT",
        message:
          "CCIE Security Exam Lab bookings are allowed only in fixed 4-hour slots."
      });
    }
  }

  // ISE Lab:
  // every 2 hours
  if (normalizedLabTopic === "ISE") {
    const allowedStartHours = [
      0, 2, 4, 6, 8, 10,
      12, 14, 16, 18, 20, 22
    ];

    if (!allowedStartHours.includes(startHour)) {
      return res.status(400).json({
        code: "INVALID_ISE_SLOT",
        message:
          "ISE Lab bookings are allowed only in fixed 2-hour slots."
      });
    }
  }
}


const start = startISO.replace("T", " ");
const endDate = new Date(
  new Date(startISO).getTime() +
  lengthMinutes * 60000
);

const end =
  endDate.getFullYear() + "-" +
  String(endDate.getMonth() + 1).padStart(2, "0") + "-" +
  String(endDate.getDate()).padStart(2, "0") + " " +
  String(endDate.getHours()).padStart(2, "0") + ":" +
  String(endDate.getMinutes()).padStart(2, "0") + ":" +
  String(endDate.getSeconds()).padStart(2, "0");


//     console.log("========== BOOKING ==========");
// console.log("START ISO:", startISO);
// console.log("START:", start);
// console.log("END:", end);
// console.log("RACK:", rack);
// console.log("VENDOR:", vendor);
// console.log("COURSE:", course);
// console.log("=============================");
    

    // =========================
    // SLOT COLLISION CHECK
    // =========================

  await conn.beginTransaction();
   await conn.execute(
  `
  SELECT id
  FROM courses
  WHERE id = ?
  FOR UPDATE
  `,
  [courseRow.id]
);

console.log("========== NEW BOOKING ==========");
console.log("RACK:", effectiveRack);
console.log("VENDOR:", vendor);
console.log("COURSE:", course);
console.log("START:", start);
console.log("END:", end);

let securityLabConflictFilter = "";
const conflictParams = [
  effectiveRack,
  vendor,
  course,
];

if (isSecurity && normalizedLabTopic === "ISE") {
  securityLabConflictFilter = "AND labTopic = ?";
  conflictParams.push("ISE");
}

if (isSecurity && normalizedLabTopic === "SECURITY_EXAM") {
  // Old Security bookings may have NULL labTopic.
  // Treat them as Security Exam bookings.
  securityLabConflictFilter =
    "AND (labTopic = ? OR labTopic IS NULL OR labTopic = '')";

  conflictParams.push("SECURITY_EXAM");
}

conflictParams.push(end, start);

const [[conflict]] = await conn.execute(
  `
  SELECT COUNT(*) as count
  FROM bookings
  WHERE rack = ?
    AND vendor = ?
    AND course = ?
    ${securityLabConflictFilter}
    AND status IN ('RESERVED','ACTIVE')
    AND startTime < ?
    AND endTime > ?
  `,
  conflictParams
);

console.log("CONFLICT COUNT:", conflict.count);
console.log("=================================");

if (conflict.count > 0) {
  await conn.rollback();

  return res.status(409).json({
    code: "SLOT_UNAVAILABLE",
    message:
      isDataCenter
        ? `The ${normalizedLabTopic} lab is unavailable for the selected timing. Please choose another lab or time.`
        : "This rack is unavailable for the selected timing. Please choose another available slot."
  });
}

    // =========================
    // TRANSACTION
    // =========================



  const [ins] = await conn.execute(
  `INSERT INTO bookings
(
  userId,
  courseId,
  vendor,
  course,
  labTopic,
  rack,
  startTime,
  endTime,
  timeZone,
  status,
  creditsUsed
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?)`,
  [
    userId,
    courseRow.id,
    vendor,
    course,
  (isDataCenter || isSecurity)
  ? normalizedLabTopic
  : null,
    effectiveRack,
start,
end,
timeZone || "Asia/Kolkata",
creditsNeeded
  ]
);

  let creditsToDeduct = creditsNeeded;

const [packages] = await conn.execute(
  `
  SELECT *
  FROM credit_packages
  WHERE userId = ?
  AND remainingCredits > 0
  AND expiryDate > NOW()
  ORDER BY expiryDate ASC
  `,
  [userId]
);

for (const pkg of packages) {

  if (creditsToDeduct <= 0) break;

  const deduct = Math.min(
    Number(pkg.remainingCredits),
    creditsToDeduct
  );

  // =========================
  // DEDUCT FROM CREDIT PACKAGE
  // =========================
  await conn.execute(
    `
    UPDATE credit_packages
    SET remainingCredits = remainingCredits - ?
    WHERE id = ?
      AND userId = ?
      AND remainingCredits >= ?
    `,
    [
      deduct,
      pkg.id,
      userId,
      deduct
    ]
  );

  // =========================
  // RECORD PACKAGE ALLOCATION
  // Used later for exact refund
  // =========================
  await conn.execute(
    `
    INSERT INTO booking_credit_allocations
    (
      bookingId,
      creditPackageId,
      creditsUsed,
      refundedCredits
    )
    VALUES (?, ?, ?, 0)
    `,
    [
      ins.insertId,
      pkg.id,
      deduct
    ]
  );

  creditsToDeduct -= deduct;
}

if (creditsToDeduct > 0) {
  throw new Error(
    "Credit deduction could not be completed."
  );
}

// =========================
// ADD LEDGER ENTRY
// =========================
await conn.execute(
  `
  INSERT INTO credit_ledger
  (userId, bookingId, delta, reason)
  VALUES (?, ?, ?, ?)
  `,
  [
    userId,
    ins.insertId,
    -creditsNeeded,
    "Booking charge"
  ]
);

// =========================
// UPDATE PHONE
// =========================
if (phone) {

  await conn.execute(
    `
    UPDATE users
    SET phone = ?
    WHERE id = ?
    `,
    [phone, userId]
  );
}

// =========================
// SYNC USERS.CREDITS
// =========================
await conn.execute(
  `
  UPDATE users
  SET credits =
  (
    SELECT COALESCE(
      SUM(remainingCredits),
      0
    )
    FROM credit_packages
    WHERE userId = ?
    AND expiryDate > NOW()
  )
  WHERE id = ?
  `,
  [userId, userId]
);

await conn.commit();

// =========================
// BOOKING CONFIRMATION EMAIL
// =========================
try {
  const [[userRow]] = await conn.execute(
    `
    SELECT fullName, email
    FROM users
    WHERE id = ?
    LIMIT 1
    `,
    [userId]
  );

  const [[bookingRow]] = await conn.execute(
    `
    SELECT
      id,
      startTime,
      endTime,
      timeZone
    FROM bookings
    WHERE id = ?
    LIMIT 1
    `,
    [ins.insertId]
  );

  if (userRow?.email && bookingRow) {
    const studentTimeZone =
      bookingRow.timeZone || RACK_TIMEZONE;

    const studentStart =
      formatBookingTime(
        bookingRow.startTime,
        studentTimeZone
      );

    const studentEnd =
      formatBookingTime(
        bookingRow.endTime,
        studentTimeZone
      );

    const istStart =
      formatBookingTime(
        bookingRow.startTime,
        RACK_TIMEZONE
      );

    const istEnd =
      formatBookingTime(
        bookingRow.endTime,
        RACK_TIMEZONE
      );

    const courseMap = {
      "security-scheduler": "CCIE Security",
      "dc-scheduler": "CCIE Data Center",
      "ei-scheduler": "CCIE Enterprise Infrastructure",
      "wireless-scheduler": "CCIE Wireless",
    };

    const courseTitle =
      courseMap[course] || course;

    await sendMail({
      to: userRow.email,
      subject: "Rack Booking Confirmed",
      html: `
        <h2>Hello ${userRow.fullName}</h2>

        <p>Your rack booking has been confirmed successfully.</p>

        <p>
          <b>Course:</b> ${courseTitle}
        </p>

        <p>
          <b>Rack:</b> Rack ${effectiveRack}
        </p>

        <p>
          <b>Your Time:</b><br>
          ${studentStart}<br>
          to<br>
          ${studentEnd}<br>
          <small>${studentTimeZone}</small>
        </p>

        <p>
          <b>IST Reference:</b><br>
          ${istStart}<br>
          to<br>
          ${istEnd}<br>
          <small>Asia/Kolkata</small>
        </p>

        <p>
          <b>Booking ID:</b> ${bookingRow.id}
        </p>
      `
    });
  }

} catch (mailErr) {
  console.error(
    "Booking confirmation email failed:",
    mailErr.message
  );
}

return res.status(201).json({
  message: "Reservation confirmed successfully.",
  creditsRemaining:
    availableCredits - creditsNeeded
});

  } catch (err) {
    await conn.rollback();
    console.error("createBooking error:", err);
    return res.status(500).json({
      message: "Unexpected system error. Please try again."
    });
  } finally {
    conn.release();
  }
}

/* =========================
   PURCHASE HISTORY
========================= */
export async function purchaseHistory(req, res) {
  try {
    const userId = req.user.id;

    const [rows] = await db.execute(
      `
      SELECT 
      productName,
      price,
      originalCredits,
      remainingCredits,
      expiryDate,
      createdAt
      FROM credit_packages
      WHERE userId = ?
      ORDER BY createdAt DESC
      `,
      [userId]
    );

    res.json(rows);

  } catch (err) {
    console.error("purchaseHistory error:", err);
    res.status(500).json({ message: "Failed to load purchase history" });
  }
}

/* =========================
   UPCOMING BOOKING
========================= */
export async function upcomingBooking(req, res) {
  try {
    const userId = req.user.id;

    const { vendor, course, labTopic } = req.query;

const isDataCenter = course === "dc-scheduler";
const isSecurity = course === "security-scheduler";

let normalizedLabTopic = null;
let rackFilter = "";
let labTopicFilter = "";

const params = [userId, vendor, course];

    // =========================
    // DATA CENTER LAB FILTER
    // =========================
    if (isDataCenter && labTopic) {
      normalizedLabTopic = String(labTopic)
        .trim()
        .toUpperCase();

      if (!DC_LAB_RACK_MAP[normalizedLabTopic]) {
        return res.status(400).json({
          message: "Invalid Data Center lab."
        });
      }

      rackFilter = "AND rack = ?";
      params.push(
        DC_LAB_RACK_MAP[normalizedLabTopic]
      );
    }

   // =========================
// SECURITY LAB FILTER
// =========================
if (isSecurity && labTopic) {
  normalizedLabTopic = String(labTopic)
    .trim()
    .toUpperCase();

  if (!["SECURITY_EXAM", "ISE"].includes(normalizedLabTopic)) {
    return res.status(400).json({
      message: "Invalid Security lab."
    });
  }

  if (normalizedLabTopic === "ISE") {
    labTopicFilter = "AND labTopic = ?";
    params.push("ISE");
  }

  if (normalizedLabTopic === "SECURITY_EXAM") {
    labTopicFilter =
      "AND (labTopic = ? OR labTopic IS NULL OR labTopic = '')";

    params.push("SECURITY_EXAM");
  }
}

    const [rows] = await db.execute(
      `
      SELECT
        id,
        vendor,
        course,
        labTopic,
        rack,
        startTime,
        endTime,
        status
      FROM bookings
      WHERE userId = ?
        AND vendor = ?
        AND course = ?
        ${rackFilter}
       ${labTopicFilter}
       AND status = 'RESERVED'
       AND endTime > CONVERT_TZ(
        UTC_TIMESTAMP(),
       '+00:00',
       '+05:30'
        )
      ORDER BY startTime ASC
      LIMIT 1
      `,
      params
    );

    if (rows.length === 0) {
      return res.json(null);
    }

    const booking = rows[0];

    const start = new Date(booking.startTime);
    const end = new Date(booking.endTime);

    const durationHours = Math.round(
      (end - start) / (1000 * 60 * 60)
    );

    const dateLabel = start.toLocaleDateString(
      "en-IN",
      {
        weekday: "long",
        day: "numeric",
        month: "short",
        year: "numeric",
      }
    );

    const timeLabel =
      `${start.toLocaleTimeString("en-IN", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })} - ${end.toLocaleTimeString("en-IN", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })}`;

    const courseMap = {
      "security-scheduler": "CCIE Security",
      "dc-scheduler": "CCIE Data Center",
      "ei-scheduler": "CCIE Enterprise Infrastructure",
    };

    return res.json({
      ...booking,

      courseTitle:
        courseMap[booking.course] ||
        booking.course,

      labLabel:
        booking.course === "dc-scheduler"
          ? booking.labTopic
          : null,

      rackLabel:
        booking.course === "dc-scheduler"
          ? null
          : `Rack ${booking.rack}`,

      durationLabel: `${durationHours} Hours`,

      dateLabel,

      timeLabel,
    });

  } catch (err) {
    console.error(
      "upcomingBooking error:",
      err
    );

    return res.status(500).json({
      message:
        "Unable to load upcoming booking."
    });
  }
}
/* =========================
   CREDIT HISTORY
========================= */
export async function creditHistory(req, res) {
  try {
    const userId = req.user.id;
    const [rows] = await db.execute(
      `SELECT id, delta, reason, createdAt
       FROM credit_ledger
       WHERE userId = ?
       ORDER BY createdAt DESC`,
      [userId]
    );

    const credits = await getUserCredits(userId);
    return res.json({
      credits,
      history: rows,
    });

  } catch (err) {
    console.error("creditHistory error:", err);
    return res.status(500).json({
      message: "Unable to load credit history."
    });
  }
}
/* =========================
   BUY CREDITS
========================= */
export async function buyCredits(req, res) {
  try {
    const userId = req.user.id;
    const { credits, price } = req.body;

    if (!credits || credits <= 0) {
      return res.status(400).json({
        message: "Invalid credit amount."
      });
    }

    const expiry = new Date();
    expiry.setMonth(expiry.getMonth() + 4);

    const [pkg] = await db.execute(
      `
      INSERT INTO credit_packages
      (userId, productName, originalCredits, remainingCredits, price, expiryDate)
      VALUES (?, ?, ?, ?, ?, ?)
      `,
      [
        userId,
        "Credit Package",
        credits,
        credits,
        price || 0,
        expiry
      ]
    );

    await db.execute(
      `
      INSERT INTO credit_ledger
      (userId, delta, reason)
      VALUES (?, ?, ?)
      `,
      [
        userId,
        credits,
        "Credit Purchase"
      ]
    );

    res.json({
      message: "Credits purchased successfully",
      packageId: pkg.insertId
    });

  } catch (err) {
    console.error("buyCredits error:", err);
    res.status(500).json({
      message: "Failed to purchase credits."
    });
  }
}

/* =========================
   AVAILABLE SLOTS
========================= */
function formatMySQLDateTime(date) {

  return (
    date.getFullYear() +
    "-" +
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0") +
    " " +
    String(date.getHours()).padStart(2, "0") +
    ":" +
    String(date.getMinutes()).padStart(2, "0") +
    ":" +
    String(date.getSeconds()).padStart(2, "0")
  );

}
export async function getAvailableSlots(req, res) {
  try {
    const {
      vendor,
      course,
      rack,
      date,
      bookingId
    } = req.query;

    // =========================
    // BASIC VALIDATION
    // =========================
    if (!vendor || !course || !rack || !date) {
      return res.status(400).json({
        message: "Missing required parameters."
      });
    }

    if (!bookingId) {
      return res.status(400).json({
        message: "Booking ID is required."
      });
    }

    // =========================
    // LOAD CURRENT BOOKING
    // =========================
    const [[currentBooking]] = await db.execute(
      `
      SELECT
        vendor,
        course,
        labTopic,
        rack,
        startTime,
        endTime
      FROM bookings
      WHERE id = ?
        AND userId = ?
        AND status IN ('RESERVED','ACTIVE')
      `,
      [
        bookingId,
        req.user.id
      ]
    );

    if (!currentBooking) {
      return res.status(404).json({
        message: "Booking not found."
      });
    }

    // Prevent request/course mismatch
    if (
      currentBooking.vendor !== vendor ||
      currentBooking.course !== course
    ) {
      return res.status(400).json({
        message: "Booking course details do not match."
      });
    }

    // =========================
    // 24-HOUR RESCHEDULE RULE
    // Student must reschedule at least
    // 24 hours before current session
    // =========================
    const currentBookingStart =
      new Date(currentBooking.startTime);

    const rescheduleCutoffTime =
      currentBookingStart.getTime() -
      (24 * 60 * 60 * 1000);

    if (Date.now() > rescheduleCutoffTime) {
      return res.status(400).json({
        code: "RESCHEDULE_WINDOW_CLOSED",
        message:
          "This booking can no longer be rescheduled. Rescheduling is allowed only up to 24 hours before the session."
      });
    }

    const isDataCenter =
      currentBooking.course === "dc-scheduler";

    const isSecurity =
      currentBooking.course === "security-scheduler";

    let effectiveRack = rack;
    let normalizedSecurityLab = null;

    // =========================
    // DATA CENTER
    // Preserve existing ACI/NDFC/UCS mapping
    // =========================
    if (isDataCenter) {
      const bookingLabTopic = String(
        currentBooking.labTopic || ""
      )
        .trim()
        .toUpperCase();

      if (
        !bookingLabTopic ||
        !DC_LAB_RACK_MAP[bookingLabTopic]
      ) {
        return res.status(400).json({
          message:
            "This Data Center booking does not have a valid lab assignment."
        });
      }

      effectiveRack =
        DC_LAB_RACK_MAP[bookingLabTopic];
    }

    // =========================
    // SECURITY LAB TYPE
    // =========================
    if (isSecurity) {
      const bookingLabTopic = String(
        currentBooking.labTopic || ""
      )
        .trim()
        .toUpperCase();

      /*
        Existing/old Security bookings with
        NULL labTopic are treated as
        Security Exam bookings.
      */
      normalizedSecurityLab =
        bookingLabTopic === "ISE"
          ? "ISE"
          : "SECURITY_EXAM";

      // ISE has one internal rack
      if (normalizedSecurityLab === "ISE") {
        effectiveRack = "1";
      }
    }

    // =========================
    // CURRENT BOOKING DURATION
    // Used by existing courses
    // =========================
    const bookingDurationMinutes =
      Math.round(
        (
          new Date(currentBooking.endTime) -
          new Date(currentBooking.startTime)
        ) / 60000
      );

    // =========================
    // SECURITY BOOKING FILTER
    // =========================
    let securityLabFilter = "";

    if (
      isSecurity &&
      normalizedSecurityLab === "ISE"
    ) {
      securityLabFilter =
        "AND labTopic = ?";
    }

    if (
      isSecurity &&
      normalizedSecurityLab === "SECURITY_EXAM"
    ) {
      securityLabFilter =
        "AND (labTopic = ? OR labTopic IS NULL OR labTopic = '')";
    }

    // =========================
    // LOAD BUSY BOOKINGS
    // =========================
    let queryParams;

    if (isSecurity) {
      queryParams = [
        vendor,
        course,
        effectiveRack,
        bookingId,
        normalizedSecurityLab,
        date
      ];
    } else {
      queryParams = [
        vendor,
        course,
        effectiveRack,
        bookingId,
        date
      ];
    }

    const [bookings] = await db.execute(
      `
      SELECT
        id,
        startTime,
        endTime
      FROM bookings
      WHERE vendor = ?
        AND course = ?
        AND rack = ?
        AND status IN ('RESERVED','ACTIVE')
        AND id <> ?
        ${securityLabFilter}
        AND DATE(startTime) = ?
      ORDER BY startTime ASC
      `,
      queryParams
    );

    // =========================
    // NEW SLOT MUST ALSO BE
    // AT LEAST 24 HOURS AWAY
    // =========================
    const minimumNewSlotTime =
      new Date(
        Date.now() +
        (24 * 60 * 60 * 1000)
      );

    const allSlots = [];

    // =========================
    // SECURITY FIXED SLOTS
    // =========================
    if (isSecurity) {
      let allowedStartHours;
      let fixedDurationMinutes;

      // ISE
      if (normalizedSecurityLab === "ISE") {
        allowedStartHours = [
          0, 2, 4, 6, 8, 10,
          12, 14, 16, 18, 20, 22
        ];

        fixedDurationMinutes = 120;
      }

      // Security Exam
      else {
        allowedStartHours = [
          0,
          4,
          8,
          12,
          16,
          20
        ];

        fixedDurationMinutes = 240;
      }

      for (const hour of allowedStartHours) {
        const slotStart =
          new Date(`${date}T00:00:00`);

        slotStart.setHours(
          hour,
          0,
          0,
          0
        );

        const slotEnd =
          new Date(
            slotStart.getTime() +
            fixedDurationMinutes * 60000
          );

        // New reschedule slot must
        // be at least 24 hours away
        if (slotStart < minimumNewSlotTime) {
          continue;
        }

        allSlots.push({
          startTime: slotStart,
          endTime: slotEnd
        });
      }
    }

    // =========================
    // EXISTING COURSES
    // DC / EI / Wireless / FCX etc.
    // Keep current hourly behaviour
    // =========================
    else {
      const dayStart =
        new Date(`${date}T00:00:00`);

      const dayEnd =
        new Date(`${date}T23:59:59`);

      for (
        let slotStart = new Date(dayStart);
        slotStart < dayEnd;
        slotStart.setHours(
          slotStart.getHours() + 1
        )
      ) {
        const currentSlotStart =
          new Date(slotStart);

        const slotEnd =
          new Date(currentSlotStart);

        slotEnd.setMinutes(
          slotEnd.getMinutes() +
          bookingDurationMinutes
        );

        // Preserve existing behaviour:
        // normal course session
        // cannot cross midnight
        if (slotEnd > dayEnd) {
          break;
        }

        // New reschedule slot must
        // be at least 24 hours away
        if (
          currentSlotStart <
          minimumNewSlotTime
        ) {
          continue;
        }

        allSlots.push({
          startTime:
            currentSlotStart,

          endTime:
            slotEnd
        });
      }
    }

    // =========================
    // REMOVE BUSY SLOTS
    // =========================
    const availableSlots =
      allSlots.filter((slot) => {
        return !bookings.some(
          (booking) => {
            const bookingStart =
              new Date(
                booking.startTime
              );

            const bookingEnd =
              new Date(
                booking.endTime
              );

            return (
              slot.startTime <
                bookingEnd &&
              slot.endTime >
                bookingStart
            );
          }
        );
      });

    // =========================
    // RETURN AVAILABLE SLOTS
    // =========================
    return res.json({
      slots: availableSlots.map(
        (slot) => ({
          startTime:
            formatMySQLDateTime(
              slot.startTime
            ),

          endTime:
            formatMySQLDateTime(
              slot.endTime
            )
        })
      )
    });

  } catch (err) {
    console.error(
      "getAvailableSlots error:",
      err
    );

    return res.status(500).json({
      message:
        "Failed to load available slots."
    });
  }
}

// 2️⃣ Insert into credit_ledger
export async function rescheduleBooking(req, res) {
  const userId = req.user.id;
  const { id } = req.params;

  const {
    rack,
    startTime,
    endTime
  } = req.body;

  // =========================
  // BASIC VALIDATION
  // =========================
  if (!rack || !startTime || !endTime) {
    return res.status(400).json({
      code: "INVALID_RESCHEDULE_INPUT",
      message: "Please select a valid rack and time slot."
    });
  }

  try {
    // =========================
    // LOAD CURRENT BOOKING
    // =========================
    const [[booking]] = await db.execute(
      `
      SELECT *
      FROM bookings
      WHERE id = ?
        AND userId = ?
        AND status IN ('RESERVED','ACTIVE')
      `,
      [id, userId]
    );

    if (!booking) {
      return res.status(404).json({
        message: "Booking not found."
      });
    }

    // =========================
    // COURSE TYPE
    // =========================
    const isDataCenter =
      booking.course === "dc-scheduler";

    const isSecurity =
      booking.course === "security-scheduler";

    // =========================
    // PARSE TIMES
    // =========================
    const currentBookingStart =
      new Date(booking.startTime);

    const currentBookingEnd =
      new Date(booking.endTime);

    const newStart =
      new Date(startTime);

    const newEnd =
      new Date(endTime);

    if (
      Number.isNaN(newStart.getTime()) ||
      Number.isNaN(newEnd.getTime())
    ) {
      return res.status(400).json({
        code: "INVALID_RESCHEDULE_TIME",
        message: "Invalid reschedule date or time."
      });
    }

    if (newEnd <= newStart) {
      return res.status(400).json({
        code: "INVALID_RESCHEDULE_RANGE",
        message: "The selected end time must be after the start time."
      });
    }

    // =========================
    // 24-HOUR RESCHEDULE WINDOW
    // Student must make the change
    // at least 24 hours before
    // CURRENT booking starts.
    // =========================
    const currentBookingCutoff =
      currentBookingStart.getTime() -
      (24 * 60 * 60 * 1000);

    if (Date.now() > currentBookingCutoff) {
      return res.status(400).json({
        code: "RESCHEDULE_WINDOW_CLOSED",
        message:
          "Rescheduling is allowed only up to 24 hours before the scheduled session."
      });
    }

    // =========================
    // NEW SLOT MUST ALSO BE
    // AT LEAST 24 HOURS AWAY
    // =========================
    const minimumNewStartTime =
      Date.now() +
      (24 * 60 * 60 * 1000);

    if (newStart.getTime() < minimumNewStartTime) {
      return res.status(400).json({
        code: "RESCHEDULE_ADVANCE_REQUIRED",
        message:
          "The new booking slot must be at least 24 hours in advance."
      });
    }

    // =========================
    // KEEP SAME BOOKING DURATION
    // Prevent direct API request
    // from changing 3h/4h/8h etc.
    // =========================
    const oldDurationMinutes =
      Math.round(
        (
          currentBookingEnd -
          currentBookingStart
        ) / 60000
      );

    const newDurationMinutes =
      Math.round(
        (
          newEnd -
          newStart
        ) / 60000
      );

    if (
      newDurationMinutes !==
      oldDurationMinutes
    ) {
      return res.status(400).json({
        code: "INVALID_RESCHEDULE_DURATION",
        message:
          "The rescheduled session must keep the original booking duration."
      });
    }

    // =========================
    // EFFECTIVE RACK
    // =========================
    let effectiveRack = String(rack);

    // =========================
    // DATA CENTER
    // Keep ACI / NDFC / UCS
    // locked to mapped rack
    // =========================
    if (isDataCenter) {
      const bookingLabTopic = String(
        booking.labTopic || ""
      )
        .trim()
        .toUpperCase();

      if (
        !bookingLabTopic ||
        !DC_LAB_RACK_MAP[bookingLabTopic]
      ) {
        return res.status(400).json({
          message:
            "This Data Center booking does not have a valid lab assignment."
        });
      }

      effectiveRack =
        DC_LAB_RACK_MAP[bookingLabTopic];
    }

    // =========================
    // SECURITY LAB
    // =========================
    let normalizedSecurityLab = null;

    if (isSecurity) {
      const bookingLabTopic = String(
        booking.labTopic || ""
      )
        .trim()
        .toUpperCase();

      /*
        Existing old Security bookings
        with no labTopic are treated as
        Security Exam bookings.
      */
      normalizedSecurityLab =
        bookingLabTopic === "ISE"
          ? "ISE"
          : "SECURITY_EXAM";

      // ISE has one internal rack
      if (normalizedSecurityLab === "ISE") {
        effectiveRack = "1";
      }

      const startHour =
        newStart.getHours();

      const startMinute =
        newStart.getMinutes();

      const startSecond =
        newStart.getSeconds();

      // All Security/ISE slots
      // start exactly on the hour.
      if (
        startMinute !== 0 ||
        startSecond !== 0
      ) {
        return res.status(400).json({
          code: "INVALID_SECURITY_SLOT",
          message:
            "Please select a valid fixed Security lab time slot."
        });
      }

      // =========================
      // SECURITY EXAM
      // 6 fixed 4-hour slots
      // =========================
      if (
        normalizedSecurityLab ===
        "SECURITY_EXAM"
      ) {
        const allowedStartHours = [
          0,
          4,
          8,
          12,
          16,
          20
        ];

        if (
          !allowedStartHours.includes(
            startHour
          )
        ) {
          return res.status(400).json({
            code: "INVALID_SECURITY_SLOT",
            message:
              "CCIE Security Exam Lab can only be rescheduled to a fixed 4-hour slot."
          });
        }

        if (newDurationMinutes !== 240) {
          return res.status(400).json({
            code: "INVALID_SECURITY_DURATION",
            message:
              "CCIE Security Exam Lab sessions must be exactly 4 hours."
          });
        }
      }

      // =========================
      // ISE
      // 12 fixed 2-hour slots
      // =========================
      if (
        normalizedSecurityLab === "ISE"
      ) {
        const allowedStartHours = [
          0, 2, 4, 6, 8, 10,
          12, 14, 16, 18, 20, 22
        ];

        if (
          !allowedStartHours.includes(
            startHour
          )
        ) {
          return res.status(400).json({
            code: "INVALID_ISE_SLOT",
            message:
              "ISE Lab can only be rescheduled to a fixed 2-hour slot."
          });
        }

        if (newDurationMinutes !== 120) {
          return res.status(400).json({
            code: "INVALID_ISE_DURATION",
            message:
              "ISE Lab sessions must be exactly 2 hours."
          });
        }
      }
    }

    // =========================
    // MYSQL DATE FORMAT
    // =========================
    const mysqlStartTime =
      startTime.replace("T", " ");

    const mysqlEndTime =
      endTime.replace("T", " ");

    // =========================
    // SECURITY CONFLICT FILTER
    // =========================
    let securityLabFilter = "";

    const conflictParams = [
      effectiveRack,
      booking.vendor,
      booking.course,
      booking.id
    ];

    if (
      isSecurity &&
      normalizedSecurityLab === "ISE"
    ) {
      securityLabFilter =
        "AND labTopic = ?";

      conflictParams.push("ISE");
    }

    if (
      isSecurity &&
      normalizedSecurityLab ===
        "SECURITY_EXAM"
    ) {
      securityLabFilter =
        "AND (labTopic = ? OR labTopic IS NULL OR labTopic = '')";

      conflictParams.push(
        "SECURITY_EXAM"
      );
    }

    conflictParams.push(
      mysqlEndTime,
      mysqlStartTime
    );

    // =========================
    // TRANSACTION
    // Conflict + History + Update
    // =========================
    const conn =
      await db.getConnection();

    try {
      await conn.query(
        "SET time_zone = '+05:30'"
      );

      await conn.beginTransaction();

      // =========================
      // CHECK CONFLICT
      // =========================
      const [conflicts] =
        await conn.execute(
          `
          SELECT id
          FROM bookings
          WHERE rack = ?
            AND vendor = ?
            AND course = ?
            AND status IN ('RESERVED','ACTIVE')
            AND id <> ?
            ${securityLabFilter}
            AND startTime < ?
            AND endTime > ?
          `,
          conflictParams
        );

      if (conflicts.length > 0) {
        await conn.rollback();

        return res.status(409).json({
          code: "SLOT_UNAVAILABLE",
          message:
            "Selected slot is already booked."
        });
      }

      // =========================
      // SAVE RESCHEDULE HISTORY
      // =========================
      await conn.execute(
        `
        INSERT INTO booking_reschedule_history
        (
          bookingId,
          userId,
          oldRack,
          oldStartTime,
          oldEndTime,
          newRack,
          newStartTime,
          newEndTime,
          rescheduledBy,
          createdAt
        )
        VALUES
        (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW()
        )
        `,
        [
          booking.id,
          userId,

          booking.rack,
          booking.startTime,
          booking.endTime,

          effectiveRack,
          mysqlStartTime,
          mysqlEndTime,

          "Student"
        ]
      );

      // =========================
      // UPDATE BOOKING
      // =========================
      await conn.execute(
        `
        UPDATE bookings
        SET rack = ?,
            startTime = ?,
            endTime = ?
        WHERE id = ?
          AND userId = ?
        `,
        [
          effectiveRack,
          mysqlStartTime,
          mysqlEndTime,
          booking.id,
          userId
        ]
      );

      await conn.commit();

    } catch (transactionError) {
      await conn.rollback();
      throw transactionError;

    } finally {
      conn.release();
    }

    return res.json({
      message:
        "Booking rescheduled successfully."
    });

  } catch (err) {
    console.error(
      "rescheduleBooking error:",
      err
    );

    return res.status(500).json({
      message:
        "Failed to reschedule booking."
    });
  }
}



/* =========================
   CANCEL BOOKING - STUDENT
========================= */
export async function cancelBooking(req, res) {
  const conn = await db.getConnection();

  try {
    const userId = req.user.id;
    const { id } = req.params;

    const reason =
      String(req.body?.reason || "")
        .trim()
        .slice(0, 255) || null;

    await conn.query(
      "SET time_zone = '+05:30'"
    );

    await conn.beginTransaction();

    // =========================
    // LOCK BOOKING
    // =========================
    const [[booking]] = await conn.execute(
      `
      SELECT
        id,
        userId,
        course,
        labTopic,
        rack,
        startTime,
        endTime,
        status,
        creditsUsed,
        TIMESTAMPDIFF(
          MINUTE,
          NOW(),
          startTime
        ) AS minutesUntilStart
      FROM bookings
      WHERE id = ?
        AND userId = ?
      FOR UPDATE
      `,
      [id, userId]
    );

    if (!booking) {
      await conn.rollback();

      return res.status(404).json({
        code: "BOOKING_NOT_FOUND",
        message: "Booking not found."
      });
    }

    // =========================
    // PREVENT DOUBLE CANCEL
    // =========================
    if (booking.status === "CANCELLED") {
      await conn.rollback();

      return res.status(409).json({
        code: "ALREADY_CANCELLED",
        message:
          "This booking has already been cancelled."
      });
    }

    if (
      !["RESERVED", "ACTIVE"].includes(
        booking.status
      )
    ) {
      await conn.rollback();

      return res.status(400).json({
        code: "BOOKING_NOT_CANCELLABLE",
        message:
          "This booking cannot be cancelled."
      });
    }

    // =========================
    // FUTURE OPTION - NOT ACTIVE
    // =========================
    /*
      If manager later wants a limit like:
      2 / 3 / 4 student cancellations per month,
      we can count rows from booking_cancellations
      where cancelledBy = 'Student'.

      Keep this commented for now.
      Do NOT enable until business confirms the rule.
    */

    // =========================
    // CANCELLATION POLICY
    // Security / ISE = 12 hours
    // Other courses = 24 hours
    // =========================
    const isSecurity =
      booking.course === "security-scheduler";

    const cancellationHours =
      isSecurity ? 12 : 24;

    const requiredMinutes =
      cancellationHours * 60;

    if (
      Number(booking.minutesUntilStart) <
      requiredMinutes
    ) {
      await conn.rollback();

      return res.status(400).json({
        code: "CANCELLATION_WINDOW_CLOSED",
        message:
          `Cancellation is allowed only up to ${cancellationHours} hours before the session.`
      });
    }

    // =========================
    // LOCK CREDIT ALLOCATIONS
    // =========================
    const [allocations] =
      await conn.execute(
        `
        SELECT
          id,
          bookingId,
          creditPackageId,
          creditsUsed,
          refundedCredits
        FROM booking_credit_allocations
        WHERE bookingId = ?
        FOR UPDATE
        `,
        [booking.id]
      );

    // =========================
    // OLD BOOKING PROTECTION
    // =========================
    if (allocations.length === 0) {
      await conn.rollback();

      return res.status(409).json({
        code: "LEGACY_BOOKING_REFUND_REQUIRED",
        message:
          "This booking was created before automatic refund tracking was enabled. Please contact the administrator for cancellation."
      });
    }

    // =========================
    // VERIFY REFUND TOTAL
    // =========================
    const totalRefundable =
      allocations.reduce(
        (total, allocation) =>
          total +
          (
            Number(allocation.creditsUsed) -
            Number(allocation.refundedCredits || 0)
          ),
        0
      );

    const expectedCredits =
      Number(booking.creditsUsed || 0);

    if (totalRefundable <= 0) {
      await conn.rollback();

      return res.status(409).json({
        code: "CREDITS_ALREADY_REFUNDED",
        message:
          "Credits for this booking have already been restored."
      });
    }

    if (
      totalRefundable !== expectedCredits
    ) {
      await conn.rollback();

      return res.status(409).json({
        code: "CREDIT_ALLOCATION_MISMATCH",
        message:
          "Unable to safely restore booking credits. Please contact the administrator."
      });
    }

    // =========================
    // RESTORE EXACT PACKAGES
    // =========================
    let totalRestored = 0;

    for (const allocation of allocations) {
      const creditsToRestore =
        Number(allocation.creditsUsed) -
        Number(allocation.refundedCredits || 0);

      if (creditsToRestore <= 0) {
        continue;
      }

      const [refundResult] =
        await conn.execute(
          `
          UPDATE credit_packages
          SET remainingCredits =
              remainingCredits + ?
          WHERE id = ?
            AND userId = ?
            AND remainingCredits + ?
                <= originalCredits
          `,
          [
            creditsToRestore,
            allocation.creditPackageId,
            userId,
            creditsToRestore
          ]
        );

      if (refundResult.affectedRows !== 1) {
        throw new Error(
          `Unable to restore credit package ${allocation.creditPackageId}.`
        );
      }

      await conn.execute(
        `
        UPDATE booking_credit_allocations
        SET refundedCredits = creditsUsed,
            refundedAt = NOW()
        WHERE id = ?
          AND refundedCredits < creditsUsed
        `,
        [allocation.id]
      );

      totalRestored += creditsToRestore;
    }

    if (
      totalRestored !== expectedCredits
    ) {
      throw new Error(
        "Credit restoration total does not match booking credits."
      );
    }

    // =========================
    // ADD POSITIVE CREDIT LEDGER
    // =========================
    await conn.execute(
      `
      INSERT INTO credit_ledger
      (
        userId,
        bookingId,
        delta,
        reason
      )
      VALUES (?, ?, ?, ?)
      `,
      [
        userId,
        booking.id,
        totalRestored,
        "Booking cancellation refund"
      ]
    );

    // =========================
    // SAVE CANCELLATION AUDIT
    // =========================
    await conn.execute(
      `
      INSERT INTO booking_cancellations
      (
        bookingId,
        userId,
        cancelledBy,
        creditsRestored,
        reason
      )
      VALUES (?, ?, ?, ?, ?)
      `,
      [
        booking.id,
        userId,
        "Student",
        totalRestored,
        reason
      ]
    );

    // =========================
    // MARK BOOKING CANCELLED
    // =========================
    const [cancelResult] =
      await conn.execute(
        `
        UPDATE bookings
        SET status = 'CANCELLED'
        WHERE id = ?
          AND userId = ?
          AND status IN ('RESERVED','ACTIVE')
        `,
        [
          booking.id,
          userId
        ]
      );

    if (
      cancelResult.affectedRows !== 1
    ) {
      throw new Error(
        "Booking cancellation status update failed."
      );
    }

    // =========================
    // SYNC USERS.CREDITS
    // =========================
    await conn.execute(
      `
      UPDATE users
      SET credits =
      (
        SELECT COALESCE(
          SUM(remainingCredits),
          0
        )
        FROM credit_packages
        WHERE userId = ?
          AND expiryDate > NOW()
      )
      WHERE id = ?
      `,
      [userId, userId]
    );

    await conn.commit();

    return res.json({
      message:
        "Booking cancelled successfully.",
      status: "CANCELLED",
      creditsRestored: totalRestored
    });

  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // Ignore rollback error
    }

    console.error(
      "cancelBooking error:",
      err
    );

    return res.status(500).json({
      code: "CANCELLATION_FAILED",
      message:
        "Unable to cancel this booking safely. Please try again."
    });

  } finally {
    conn.release();
  }
}