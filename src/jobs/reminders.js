import cron from "node-cron";
import db from "../config/db.js";
import { sendMail } from "../services/mailer.js";

console.log("Reminder cron loaded...");

const RACK_TIMEZONE = "Asia/Kolkata";

function parseIstDateTime(value) {
  if (!value) return null;

  const text = String(value)
    .replace(" ", "T")
    .replace("Z", "");

  return new Date(`${text}+05:30`);
}

function formatEmailTime(value, timeZone) {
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



cron.schedule("* * * * *", async () => {
  try {
    console.log("Checking reminders...");

    const [rows] = await db.execute(`
      SELECT
       b.id,
       b.startTime,
       b.endTime,
       b.timeZone,
       b.course,
       b.labTopic,
        b.rack,
        u.email,
        u.fullName,
        c.name
      FROM bookings b
      JOIN users u
        ON u.id = b.userId
      JOIN courses c
        ON c.id = b.courseId
      WHERE b.reminderSent = 0
        AND b.status = 'RESERVED'
        AND TIMESTAMPDIFF(
          MINUTE,
          CONVERT_TZ(
            UTC_TIMESTAMP(),
            '+00:00',
            '+05:30'
          ),
          b.startTime
        ) BETWEEN 19 AND 20
    `);

    console.log("Rows found:", rows.length);

    for (const r of rows) {
  try {
    const isDataCenter =
      r.course === "dc-scheduler";

    const studentTimeZone =
      r.timeZone || RACK_TIMEZONE;

    const studentStart =
      formatEmailTime(
        r.startTime,
        studentTimeZone
      );

    const studentEnd =
      formatEmailTime(
        r.endTime,
        studentTimeZone
      );

    const istStart =
      formatEmailTime(
        r.startTime,
        RACK_TIMEZONE
      );

    const istEnd =
      formatEmailTime(
        r.endTime,
        RACK_TIMEZONE
      );

    console.log(
      "Sending reminder to:",
      r.email
    );

    await sendMail({
      to: r.email,
      subject: "Lab Starting in 20 Minutes",
      html: `
        <h2>Hello ${r.fullName}</h2>

        <p>Your lab starts in 20 minutes.</p>

        <p>
          <b>Course:</b> ${r.name}
        </p>

        <p>
          <b>${isDataCenter ? "Lab" : "Rack"}:</b>
          ${
            isDataCenter
              ? (r.labTopic || "Data Center Lab")
              : `Rack ${r.rack}`
          }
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
          <b>Booking ID:</b> ${r.id}
        </p>
      `
    });

    await db.execute(
      `
      UPDATE bookings
      SET reminderSent = 1
      WHERE id = ?
        AND reminderSent = 0
      `,
      [r.id]
    );

    console.log(
      "Reminder updated:",
      r.id
    );

  } catch (mailErr) {
    console.error(
      `Reminder failed for booking ${r.id}:`,
      mailErr.message
    );
  }
}

  } catch (err) {
    console.error(
      "Reminder cron error:",
      err
    );
  }
});