
import dotenv from "dotenv";
import nodemailer from "nodemailer";

dotenv.config();

const gmailUser = process.env.GMAIL_USER;
const gmailPassword = process.env.GMAIL_APP_PASSWORD;
const recipient = process.argv[2];

if (!gmailUser || !gmailPassword) {
  console.error("Gmail credentials missing. Check Backend .env file.");
  process.exit(1);
}

if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
  console.error("Usage: node scripts/testEmail.js your-email@gmail.com");
  process.exit(1);
}

const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  auth: {
    user: gmailUser,
    pass: gmailPassword,
  },
});

try {
  const info = await transporter.sendMail({
    from: `"Y.K. Classes" <${gmailUser}>`,
    to: recipient,
    subject: "Y.K. Classes - Email Configuration Test",
    text: "Congratulations! Y.K. Classes ACST email notification system is connected successfully.",
    html: `
      <div style="font-family:Arial,sans-serif;padding:20px">
        <h2>Y.K. Classes</h2>
        <p>Congratulations!</p>
        <p>Your Gmail SMTP connection is working successfully.</p>
        <p>ACST email notification setup is ready for the next implementation steps.</p>
      </div>
    `,
  });

  console.log("Test email sent successfully!");
  console.log("Message ID:", info.messageId);
} catch (error) {
  console.error("Email sending failed:", error.message);
  process.exit(1);
}
