import { Pool } from 'pg';
import nodemailer from 'nodemailer';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    type: 'OAuth2',
    user: 'sales@tech-innovations.io',
    clientId: process.env.GMAIL_CLIENT_ID,
    clientSecret: process.env.GMAIL_CLIENT_SECRET,
    refreshToken: process.env.GMAIL_REFRESH_TOKEN,
  },
});

const HUBSPOT_API_BASE = 'https://api.hubapi.com';
const SALES_REPS = process.env.SALES_REP_EMAILS.split(',').map(email => email.trim());

async function getContactDetails(contactId) {
  const response = await fetch(
    `${HUBSPOT_API_BASE}/crm/v3/objects/contacts/${contactId}?properties=firstname,lastname,email,notes_last_contacted,createdate,hubspot_owner_id`,
    {
      headers: {
        Authorization: `Bearer ${process.env.HUBSPOT_PRIVATE_APP_TOKEN}`,
        'Content-Type': 'application/json',
      },
    }
  );

  if (!response.ok) {
    throw new Error(`HubSpot API error: ${response.statusText}`);
  }

  return await response.json();
}

function hasBeenContacted(contact) {
  const lastContacted = contact.properties.notes_last_contacted;
  const createdAt = new Date(contact.properties.createdate);

  if (!lastContacted) {
    return false;
  }

  const lastContactedDate = new Date(lastContacted);
  return lastContactedDate > createdAt;
}

async function sendReminderEmail(repEmail, contactName, contactId, reminderNumber) {
  const subject = `⏰ Reminder #${reminderNumber}: Follow up with ${contactName}`;
  const htmlBody = `
    <h2>Follow-up Reminder</h2>
    <p>You haven't reached out to <strong>${contactName}</strong> yet.</p>
    <p>This is reminder <strong>#${reminderNumber}</strong> — please contact them ASAP.</p>
    <p><a href="https://app-na2.hubspot.com/contacts/246029236/contact/${contactId}">View in HubSpot</a></p>
  `;

  await transporter.sendMail({
    from: 'sales@tech-innovations.io',
    to: repEmail,
    subject,
    html: htmlBody,
  });
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const now = new Date();

    // Get all leads that need reminder checks
    const records = await pool.query(
      `SELECT * FROM lead_notifications 
       WHERE follow_up_completed_at IS NULL 
       AND initial_notification_sent_at IS NOT NULL`
    );

    for (const record of records.rows) {
      const { contact_id, contact_name, reminder_1_sent_at, reminder_2_sent_at, reminder_3_sent_at } = record;

      const contact = await getContactDetails(contact_id);

      // If they've been contacted, mark as complete
      if (hasBeenContacted(contact)) {
        await pool.query(
          `UPDATE lead_notifications SET follow_up_completed_at = NOW() WHERE contact_id = $1`,
          [contact_id]
        );
        console.log(`Lead ${contact_name} marked as followed up`);
        continue;
      }

      // Check 24hr, 48hr, 72hr windows
      const createdAt = new Date(record.initial_notification_sent_at);
      const hoursSinceCreated = (now - createdAt) / (1000 * 60 * 60);

      // Reminder 1: 24 hours
      if (hoursSinceCreated >= 24 && !reminder_1_sent_at) {
        for (const repEmail of SALES_REPS) {
          await sendReminderEmail(repEmail, contact_name, contact_id, 1);
        }
        await pool.query(
          `UPDATE lead_notifications SET reminder_1_sent_at = NOW() WHERE contact_id = $1`,
          [contact_id]
        );
        console.log(`Reminder 1 sent for ${contact_name}`);
      }

      // Reminder 2: 48 hours
      else if (hoursSinceCreated >= 48 && !reminder_2_sent_at) {
        for (const repEmail of SALES_REPS) {
          await sendReminderEmail(repEmail, contact_name, contact_id, 2);
        }
        await pool.query(
          `UPDATE lead_notifications SET reminder_2_sent_at = NOW() WHERE contact_id = $1`,
          [contact_id]
        );
        console.log(`Reminder 2 sent for ${contact_name}`);
      }

      // Reminder 3: 72 hours (then escalate to Andre)
      else if (hoursSinceCreated >= 72 && !reminder_3_sent_at) {
        const andresEmail = 'andre@tech-innovations.io';
        const subject = `🚨 ESCALATION: ${contact_name} still not contacted after 72 hours`;
        const htmlBody = `
          <h2>Lead Escalation</h2>
          <p><strong>${contact_name}</strong> has not been contacted after 72 hours.</p>
          <p>This lead needs immediate attention.</p>
          <p><a href="https://app-na2.hubspot.com/contacts/246029236/contact/${contact_id}">View in HubSpot</a></p>
        `;

        await transporter.sendMail({
          from: 'sales@tech-innovations.io',
          to: andresEmail,
          subject,
          html: htmlBody,
        });

        await pool.query(
          `UPDATE lead_notifications SET reminder_3_sent_at = NOW() WHERE contact_id = $1`,
          [contact_id]
        );
        console.log(`Escalation sent to Andre for ${contact_name}`);
      }
    }

    res.status(200).json({ message: 'Reminders processed' });
  } catch (error) {
    console.error('Error in reminder handler:', error);
    res.status(500).json({ error: error.message });
  }
}
