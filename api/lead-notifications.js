import { Pool } from 'pg';
import nodemailer from 'nodemailer';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Gmail transporter (reuse from business card scanner)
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

// Fetch recent leads from HubSpot
async function getRecentLeads() {
  const response = await fetch(`${HUBSPOT_API_BASE}/crm/v3/objects/contacts?limit=100`, {
    headers: {
      Authorization: `Bearer ${process.env.HUBSPOT_PRIVATE_APP_TOKEN}`,
      'Content-Type': 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`HubSpot API error: ${response.statusText}`);
  }

  const data = await response.json();
  return data.results || [];
}

// Fetch a single contact for detailed info
async function getContactDetails(contactId) {
  const response = await fetch(
    `${HUBSPOT_API_BASE}/crm/v3/objects/contacts/${contactId}?properties=firstname,lastname,email,notes_last_contacted,lifecyclestage,createdate,hubspot_owner_id`,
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

// Send email to all sales reps
async function sendEmailToReps(subject, htmlBody) {
  const mailOptions = {
    from: 'sales@tech-innovations.io',
    to: SALES_REPS.join(', '),
    subject,
    html: htmlBody,
  };

  try {
    await transporter.sendMail(mailOptions);
    console.log(`Email sent: ${subject}`);
  } catch (error) {
    console.error('Error sending email:', error);
    throw error;
  }
}

// Main handler
export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const leads = await getRecentLeads();

    for (const lead of leads) {
      const contactId = lead.id;
      const contact = await getContactDetails(contactId);
      const props = contact.properties;

      // Only process "Lead" lifecycle stage
      if (props.lifecyclestage !== 'lead') {
        continue;
      }

      // Check if already tracked
      const existingRecord = await pool.query(
        'SELECT id FROM lead_notifications WHERE contact_id = $1',
        [contactId]
      );

      if (existingRecord.rows.length === 0) {
        // New lead — send initial notification
        const firstName = props.firstname || 'N/A';
        const lastName = props.lastname || 'N/A';
        const email = props.email || 'N/A';

        const subject = `🔥 New Lead: ${firstName} ${lastName}`;
        const htmlBody = `
          <h2>New Lead Assigned</h2>
          <p><strong>Name:</strong> ${firstName} ${lastName}</p>
          <p><strong>Email:</strong> ${email}</p>
          <p><strong>Created:</strong> ${new Date(props.createdate).toLocaleString()}</p>
          <p style="color: red; font-weight: bold;">⏰ Follow up within 24 hours or you'll get a reminder!</p>
          <p><a href="https://app-na2.hubspot.com/contacts/246029236/contact/${contactId}">View in HubSpot</a></p>
        `;

        await sendEmailToReps(subject, htmlBody);

        // Log to database
        await pool.query(
          `INSERT INTO lead_notifications (contact_id, contact_email, contact_name, initial_notification_sent_at)
           VALUES ($1, $2, $3, NOW())`,
          [contactId, email, `${firstName} ${lastName}`]
        );

        console.log(`Initial notification sent for lead: ${firstName} ${lastName}`);
      }
    }

    res.status(200).json({ message: 'Lead notifications processed' });
  } catch (error) {
    console.error('Error in lead notification handler:', error);
    res.status(500).json({ error: error.message });
  }
}