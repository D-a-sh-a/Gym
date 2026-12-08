const cron = require('node-cron');
const axios = require('axios');
axios.defaults.headers.common['ngrok-skip-browser-warning'] = 'true';
const db = require('../database/db');

const BAS_URL = 'https://operation-profound-anew.ngrok-free.dev/base/hs/sync';
const BAS_AUTH = { username: 'Адміністратор', password: '' };

function formatIsoLocal(dateVal) {
  const d = new Date(dateVal);
  const datePart = d.toLocaleDateString('en-CA');
  const timePart = d.toTimeString().slice(0, 8);
  return `${datePart}T${timePart}`;
}

async function markNoShowBookings() {
  let connection;
  const unpaidForBas = [];

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [expired] = await connection.query(`
      SELECT b.id, b.client_id, b.payment_status, b.start_time,
             p.cost, p.title AS service_title, p.bas_guid AS service_bas_guid,
             c.bas_guid AS client_bas_guid
      FROM bookings b
      JOIN price_list p ON b.price_id = p.id
      JOIN clients c ON b.client_id = c.id
      WHERE b.status = 'scheduled'
        AND b.end_time < NOW()
      FOR UPDATE
    `);

    for (const b of expired) {
      await connection.query("UPDATE bookings SET status = 'no_show' WHERE id = ?", [b.id]);

      if (b.payment_status === 'unpaid') {
        await connection.query(
          "UPDATE clients SET deposit_balance = deposit_balance - ? WHERE id = ?",
          [b.cost, b.client_id]
        );

        if (b.client_bas_guid) {
          unpaidForBas.push(b);
        }
      }
    }

    await connection.commit();

    if (expired.length > 0) {
      console.log(`[CRON] Позначено як неявку (no_show): ${expired.length} запис(ів).`);
    }

    for (const booking of unpaidForBas) {
      try {
        const basResponse = await axios.post(`${BAS_URL}/sale`, {
          action_type: 'sale_only',
          doc_date: formatIsoLocal(booking.start_time),
          client_guid: booking.client_bas_guid,
          service_guid: booking.service_bas_guid,
          service_title: booking.service_title,
          sum: booking.cost,
          payment_method: 'balance'
        }, { auth: BAS_AUTH });

        if (basResponse.data && basResponse.data.bas_doc_guid) {
          await db.query(
            "UPDATE bookings SET bas_doc_guid = ? WHERE id = ?",
            [basResponse.data.bas_doc_guid, booking.id]
          );
        }
      } catch (err) {
        console.error(`[BAS] Помилка вивантаження no_show (booking #${booking.id}):`, err.response?.data || err.message);
      }
    }
  } catch (error) {
    if (connection) await connection.rollback();
    console.error('[CRON] Помилка оновлення статусів no_show:', error.message);
  } finally {
    if (connection) connection.release();
  }
}

async function syncDailyPiecework(targetDate = null) {
  const dateStr = targetDate || new Date().toLocaleDateString('en-CA');

  const [rows] = await db.query(`
    SELECT t.bas_guid AS trainer_guid, COUNT(b.id) AS count
    FROM bookings b
    JOIN trainers t ON b.trainer_id = t.id
    WHERE b.status IN ('attended', 'no_show')
      AND DATE(b.start_time) = ?
      AND t.bas_guid IS NOT NULL
    GROUP BY t.id, t.bas_guid
  `, [dateStr]);

  if (rows.length === 0) {
    return;
  }

  await axios.post(`${BAS_URL}/piecework`, {
    date: dateStr,
    items: rows
  }, { auth: BAS_AUTH });

  console.log(`[BAS] Виробіток за ${dateStr} синхронізовано (${rows.length} тренер(ів)).`);
}

async function syncMissedRecordsToBAS(daysBack = 7) {
  try {
    const [missedSales] = await db.query(`
      SELECT b.id, b.status, b.payment_status, b.start_time,
             p.cost, p.title AS service_title, p.bas_guid AS service_guid,
             c.bas_guid AS client_guid
      FROM bookings b
      JOIN clients c ON b.client_id = c.id
      JOIN price_list p ON b.price_id = p.id
      WHERE b.status IN ('attended', 'no_show')
        AND b.bas_doc_guid IS NULL
        AND c.bas_guid IS NOT NULL
        AND p.bas_guid IS NOT NULL
      ORDER BY b.start_time ASC
    `);

    for (const b of missedSales) {
      const isPaidAtDesk = b.payment_status === 'paid_at_desk';
      try {
        const res = await axios.post(`${BAS_URL}/sale`, {
          action_type: isPaidAtDesk ? 'both' : 'sale_only',
          doc_date: formatIsoLocal(b.start_time),
          client_guid: b.client_guid,
          service_guid: b.service_guid,
          service_title: b.service_title,
          sum: b.cost,
          payment_method: isPaidAtDesk ? 'cash' : 'balance'
        }, { auth: BAS_AUTH });

        if (res.data && res.data.bas_doc_guid) {
          await db.query("UPDATE bookings SET bas_doc_guid = ? WHERE id = ?", [res.data.bas_doc_guid, b.id]);
          console.log(`[BAS SYNC] Довантажено реалізацію #${b.id} -> ${res.data.bas_doc_guid}`);
        }
      } catch (err) {
        console.error(`[BAS SYNC] Збій на записі #${b.id}:`, err.response?.data || err.message);
        return;
      }
    }

    const [activeDates] = await db.query(`
      SELECT DISTINCT DATE_FORMAT(b.start_time, '%Y-%m-%d') AS work_date
      FROM bookings b
      JOIN trainers t ON b.trainer_id = t.id
      WHERE b.status IN ('attended', 'no_show')
        AND b.start_time >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
        AND t.bas_guid IS NOT NULL
      ORDER BY work_date ASC
    `, [daysBack]);

    for (const row of activeDates) {
      try {
        await syncDailyPiecework(row.work_date);
      } catch (err) {
        console.error(`[BAS SYNC] Помилка виробітку за ${row.work_date}:`, err.response?.data || err.message);
        return;
      }
    }
  } catch (err) {
    console.error('[BAS SYNC] Помилка довивантаження:', err.message);
  }
}

function initCronJobs() {
  (async () => {
    await markNoShowBookings();
    await syncMissedRecordsToBAS(60);
  })();

  cron.schedule('15 10-23 * * *', async () => {
    await markNoShowBookings();
    await syncMissedRecordsToBAS(7);
  });

  cron.schedule('30 23 * * *', async () => {
    try {
      await syncDailyPiecework();
    } catch (err) {
      console.error('[BAS] Помилка вечірнього вивантаження виробітку:', err.response?.data || err.message);
    }
  });

  console.log('[CRON] Планувальник запущено');
}

module.exports = { initCronJobs, syncMissedRecordsToBAS };