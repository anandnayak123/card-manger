// cron.js — schedules a daily check of every card's due date and emails
// the owner at each configured checkpoint. Checkpoints are expressed as
// "days before the due date": positive numbers fire before the due date,
// 0 fires on the due date itself, and negative numbers fire that many
// days AFTER the due date (overdue reminders).
//
// Default checkpoints: 5 days before, 2 days before, due today, and then
// a daily critical/urgent reminder on EACH of the 3 days after the due
// date (1, 2 and 3 days overdue) — not just a single one-off on day 3.
//
// Each checkpoint is only emailed once per due date — the reminders reset
// automatically as soon as the due date itself changes (e.g. after a
// payment that advances it to next month).
//
// Cards with no outstanding balance (usedLimit <= 0) are skipped entirely
// — nothing is "due", so no reminder (including the overdue/critical one)
// is ever sent for them, however old the due date is.

const cron = require("node-cron");
const db = require("./db");
const { sendDueDateReminder } = require("./mailer");

function daysBetween(fromDate, toDate) {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const a = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  const b = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate());
  return Math.round((b - a) / MS_PER_DAY);
}

// Parses "5,2,0,-1,-2,-3" -> [5, 2, 0, -1, -2, -3] (sorted descending,
// invalid entries dropped). Falls back to the same list if the env var is
// missing or unparseable.
function getReminderThresholds() {
  const raw = process.env.REMINDER_DAYS_BEFORE;
  if (!raw) return [5, 2, 0, -1, -2, -3];

  const parsed = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));

  if (parsed.length === 0) return [5, 2, 0, -1, -2, -3];
  return [...new Set(parsed)].sort((a, b) => b - a);
}

async function checkDueDates() {
  const thresholds = getReminderThresholds();
  const today = new Date();
  const cards = await db.getAllCards();

  for (const card of cards) {
    if (!card.dueDate) continue;

    // No outstanding balance -> nothing is due. Never flag this as
    // overdue/critical and never email about it, no matter how old the
    // due date is.
    if (!(Number(card.usedLimit) > 0)) continue;

    const due = new Date(card.dueDate);
    if (isNaN(due.getTime())) continue;

    const daysLeft = daysBetween(today, due);
    const alreadySent = card.remindersSent || [];

    // Every checkpoint that has been reached but not yet handled.
    const pending = thresholds.filter((t) => daysLeft <= t && !alreadySent.includes(t));
    if (pending.length === 0) continue;

    // If several are pending at once (card added close to its due date, or
    // the server slept through a day), send ONE email for the most urgent
    // checkpoint and quietly mark the earlier ones as done — no email spam.
    const mostUrgent = Math.min(...pending);

    const user = await db.getUserById(card.userId);
    if (!user || !user.email) continue;

    try {
      await sendDueDateReminder({
        toEmail: user.email,
        username: user.username,
        card,
        daysLeft,
      });
      for (const t of pending) await db.markReminderSent(card.id, t);
      console.log(
        `[cron] Reminder (${mostUrgent}-day checkpoint) sent to ${user.email} for ${card.bank} card ending ${card.last4} (${daysLeft} day(s) left).`
      );
    } catch (err) {
      console.error(`[cron] Failed to send reminder for card ${card.id}:`, err.message);
    }
  }
}

function start() {
  // Runs once immediately on every boot — including every time an external
  // pinger wakes the service back up from sleep on Render's free tier.
  // Safe to run this often: checkDueDates() only ever emails a checkpoint
  // once per due date (see remindersSent), so repeated runs are harmless.
  checkDueDates().catch((err) => console.error("[cron] startup checkDueDates error:", err));

  // Also runs at 9:00 AM and 9:00 PM India time, in case the process
  // happens to already be awake at those moments. This is a backup, not
  // the primary mechanism — see the /api/cron/run-due-check endpoint in
  // server.js, which is what an external scheduler should actually call
  // at those same times to reliably wake the service AND run the check.
  cron.schedule(
    "0 9,21 * * *",
    () => {
      checkDueDates().catch((err) => console.error("[cron] checkDueDates error:", err));
    },
    { timezone: "Asia/Kolkata" }
  );
  const thresholds = getReminderThresholds().join(", ");
  console.log(`[cron] Due-date reminder job scheduled for 09:00 and 21:00 IST daily (checkpoints: ${thresholds} day(s) before due; negative = days overdue).`);
}

module.exports = { start, checkDueDates };
