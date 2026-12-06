import cron from "node-cron";
import db from "../config/db.js";
import { sendMail } from "../services/mailer.js";

console.log("Reminder cron loaded...");

cron.schedule("* * * * *", async () => {
  try {
    console.log("Checking reminders...");

    const [rows] = await db.execute(`
      SELECT
        b.id,
        b.startTime,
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
              <b>Start Time:</b> ${r.startTime}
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