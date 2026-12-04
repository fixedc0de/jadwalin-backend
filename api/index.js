import express from 'express';
import { sql } from '@vercel/postgres';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import { randomInt } from 'node:crypto';
import nodemailer from 'nodemailer';

const app = express();

// --- KONFIGURASI ---
const JWT_SECRET = process.env.JWT_SECRET;
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// Store untuk blacklist token (dalam produksi, gunakan Redis/database)
const tokenBlacklist = new Set();

// Middleware Dasar
app.use(cors());
app.use(express.json());

// --- DATABASE HELPER ---
let dbInitialized = false;

async function initDB() {
  if (dbInitialized) return;
  try {
    // Buat tabel users dengan field tambahan untuk profile
    await sql`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password TEXT NOT NULL,
        name VARCHAR(255) NOT NULL,
        full_name VARCHAR(255),
        verified_status BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS otp_codes (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        otp VARCHAR(6) NOT NULL,
        purpose VARCHAR(30) NOT NULL DEFAULT 'verification',
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `;

    await sql`
      ALTER TABLE otp_codes
      ADD COLUMN IF NOT EXISTS purpose VARCHAR(30) NOT NULL DEFAULT 'verification'
    `;

    // Buat tabel jadwal dengan field is_active dan last_sync_timestamp
    await sql`
      CREATE TABLE IF NOT EXISTS jadwal (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        android_id INTEGER NOT NULL,
        judul VARCHAR(255) NOT NULL,
        deskripsi TEXT,
        waktu_mulai VARCHAR(50) NOT NULL,
        kategori VARCHAR(100),
        lokasi VARCHAR(255),
        is_active BOOLEAN DEFAULT TRUE,
        is_recurring BOOLEAN DEFAULT FALSE,
        hari_dalam_minggu INTEGER DEFAULT 0,
        menit_sebelumnya INTEGER DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, android_id)
      )
    `;
    
    dbInitialized = true;
    console.log('Database tables initialized.');
  } catch (error) {
    console.error('Error initializing DB:', error);
  }
}

// Jalankan inisialisasi DB saat server mulai
initDB();

// --- MIDDLEWARE AUTHENTIKASI ---
const authenticateToken = (req, res, next) => {
  // Ambil token dari header Authorization (case-insensitive)
  const authHeader = req.headers.authorization;
  
  // Cek apakah header ada dan formatnya "Bearer <token>"
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ 
      success: false, 
      message: 'Token tidak ditemukan atau format salah. Gunakan: Authorization: Bearer <token>' 
    });
  }

  const token = authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ 
      success: false, 
      message: 'Token tidak ditemukan.' 
    });
  }

  // Cek apakah token ada di blacklist (logout)
  if (tokenBlacklist.has(token)) {
    return res.status(401).json({ 
      success: false, 
      message: 'Token telah diblacklist (logout).' 
    });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      // Token expired atau invalid selalu kembalikan 401
      return res.status(401).json({ 
        success: false, 
        message: err.name === 'TokenExpiredError' ? 'Token telah kadaluarsa' : 'Token tidak valid' 
      });
    }
    req.user = user;
    next();
  });
};

// --- ROUTES ---

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendOtpEmail(email, name, purpose = 'verification') {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('EMAIL_USER and EMAIL_PASS are not configured.');
  }

  const otp = randomInt(100000, 1000000).toString();
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  const isPasswordReset = purpose === 'password_reset';

  await sql`DELETE FROM otp_codes WHERE email = ${email} AND purpose = ${purpose}`;
  await sql`
    INSERT INTO otp_codes (email, otp, purpose, expires_at)
    VALUES (${email}, ${otp}, ${purpose}, ${expiresAt.toISOString()})
  `;

  await transporter.sendMail({
    from: `"Jadwalin App" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: isPasswordReset ? 'Kode Reset Password - Jadwalin' : 'Kode Verifikasi OTP - Jadwalin',
    html: `
      <div style="font-family: sans-serif; padding: 20px;">
        <h2>${isPasswordReset ? 'Reset Password Jadwalin' : `Halo ${escapeHtml(name || 'Pengguna Jadwalin')}!`}</h2>
        <p>${isPasswordReset
          ? `Kami menerima permintaan untuk mereset password akun Jadwalin Anda. Halo ${escapeHtml(name || 'Pengguna')}, kode OTP reset password Anda adalah:`
          : 'Kode verifikasi pendaftaran akun Jadwalin Anda adalah:'}</p>
        <h1 style="color: #4F46E5; letter-spacing: 5px;">${otp}</h1>
        <p>Kode ini berlaku selama <strong>5 menit</strong>. ${isPasswordReset ? 'Jika Anda tidak meminta reset password, abaikan email ini.' : 'Jangan berikan kode ini kepada siapapun.'}</p>
      </div>
    `
  });
}

// 1. Register
app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ success: false, message: 'Data tidak lengkap.' });
    }

    const existingUser = await sql`SELECT * FROM users WHERE email = ${email}`;
    if (existingUser.rows.length > 0) {
      return res.status(409).json({ success: false, message: 'Email sudah terdaftar.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const userResult = await sql`
      INSERT INTO users (email, password, name) 
      VALUES (${email}, ${hashedPassword}, ${name})
      RETURNING id
    `;

    try {
      await sendOtpEmail(email, name);
    } catch (emailError) {
      console.error('Failed to send registration OTP:', emailError);
      try {
        await sql`DELETE FROM users WHERE id = ${userResult.rows[0].id} AND verified_status = FALSE`;
        await sql`DELETE FROM otp_codes WHERE email = ${email}`;
      } catch (cleanupError) {
        console.error('Failed to clean up registration after OTP send failure:', cleanupError);
      }

      return res.status(502).json({
        success: false,
        message: 'Registrasi gagal karena email OTP tidak dapat dikirim. Silakan coba kembali.'
      });
    }

    res.status(201).json({
      success: true,
      message: 'Registrasi berhasil. Silakan cek email Anda untuk kode verifikasi OTP.',
      email
    });
  } catch (error) {
    console.error('Register error:', error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  }
});

// 2. Verify email OTP
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).json({ success: false, message: 'Email dan kode OTP wajib diisi' });
    }

    const result = await sql`
      WITH consumed_otp AS (
        DELETE FROM otp_codes
        WHERE id = (
          SELECT id FROM otp_codes
          WHERE email = ${email} AND otp = ${otp}
            AND purpose = 'verification' AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 1
        )
        RETURNING email
      )
      UPDATE users
      SET verified_status = TRUE
      FROM consumed_otp
      WHERE users.email = consumed_otp.email
      RETURNING users.id, users.email, users.name
    `;

    if (result.rows.length === 0) {
      const userResult = await sql`SELECT id FROM users WHERE email = ${email}`;
      if (userResult.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'User tidak ditemukan' });
      }
      return res.status(400).json({ success: false, message: 'Kode OTP salah atau telah kadaluarsa' });
    }

    const user = result.rows[0];
    const token = jwt.sign(
      { id: user.id, email: user.email, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      success: true,
      message: 'Verifikasi email berhasil',
      token,
      user
    });
  } catch (error) {
    console.error('Verify OTP error:', error);
    res.status(500).json({ success: false, message: 'Gagal memverifikasi OTP' });
  }
});

// 3. Resend email OTP
app.post('/api/auth/resend-otp', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email wajib diisi' });
    }

    const userResult = await sql`SELECT name, verified_status FROM users WHERE email = ${email}`;
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Email tidak ditemukan' });
    }
    if (userResult.rows[0].verified_status) {
      return res.status(400).json({ success: false, message: 'Email sudah terverifikasi' });
    }

    await sendOtpEmail(email, userResult.rows[0].name);
    res.json({ success: true, message: 'Kode OTP baru telah dikirim ke email Anda' });
  } catch (error) {
    console.error('Resend OTP error:', error);
    res.status(500).json({ success: false, message: 'Gagal mengirim ulang OTP' });
  }
});

// 4. Request password reset OTP
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email wajib diisi' });
    }

    const userResult = await sql`SELECT name FROM users WHERE email = ${email}`;
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Email tidak ditemukan' });
    }

    await sendOtpEmail(email, userResult.rows[0].name, 'password_reset');
    res.json({ success: true, message: 'Kode OTP reset password telah dikirim ke email Anda' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ success: false, message: 'Gagal mengirim kode reset password' });
  }
});

// 5. Reset password with OTP
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;
    if (!email || !otp || !newPassword) {
      return res.status(400).json({ success: false, message: 'Semua field wajib diisi' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'Password minimal 6 karakter' });
    }
    if (typeof otp !== 'string' || !/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'Kode OTP salah atau telah kadaluarsa' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const result = await sql`
      WITH consumed_otp AS (
        DELETE FROM otp_codes
        WHERE id = (
          SELECT id FROM otp_codes
          WHERE email = ${email} AND otp = ${otp}
            AND purpose = 'password_reset' AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 1
        )
        RETURNING email
      )
      UPDATE users
      SET password = ${hashedPassword}
      FROM consumed_otp
      WHERE users.email = consumed_otp.email
      RETURNING users.id
    `;

    if (result.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Kode OTP salah atau telah kadaluarsa' });
    }

    await sql`DELETE FROM otp_codes WHERE email = ${email} AND purpose = 'password_reset'`;
    res.json({
      success: true,
      message: 'Password Anda berhasil diperbarui. Silakan login dengan password baru.'
    });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ success: false, message: 'Gagal memperbarui password' });
  }
});

// 2. Login
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email dan password wajib diisi.' });
    }

    const result = await sql`SELECT * FROM users WHERE email = ${email}`;
    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Kredensial salah.' });
    }

    const user = result.rows[0];
    const validPassword = await bcrypt.compare(password, user.password);

    if (!validPassword) {
      return res.status(401).json({ success: false, message: 'Kredensial salah.' });
    }

    if (!user.verified_status) {
      return res.status(403).json({ success: false, message: 'Email belum diverifikasi.' });
    }

    const token = jwt.sign({ id: user.id, email: user.email, name: user.name }, JWT_SECRET, { expiresIn: '7d' });

    res.json({ success: true, message: 'Login berhasil', data: { user: { id: user.id, email: user.email, name: user.name }, token } });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'Server error.', error: error.message });
  }
});

// 3. Get Jadwal - SELALU mengembalikan Array [] jika sukses (raw array, no wrapper)
// Menambahkan metadata last_sync_timestamp untuk UI
app.get('/api/jadwal', authenticateToken, async (req, res) => {
  try {
    const result = await sql`SELECT * FROM jadwal WHERE user_id = ${req.user.id} ORDER BY waktu_mulai ASC`;
    // Kembalikan array langsung dengan tambahan metadata last_sync_timestamp
    const jadwalData = result.rows || [];
    const lastSyncTimestamp = new Date().toISOString();
    
    // Tambahkan metadata ke response header atau sebagai properti khusus
    res.set('X-Last-Sync-Timestamp', lastSyncTimestamp);
    res.json({ success: true, data: jadwalData });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal ambil jadwal.', error: error.message });
  }
});

// 4. Create Jadwal - mendukung field lokasi dan is_active (snake_case)
app.post('/api/jadwal', authenticateToken, async (req, res) => {
  try {
    const { judul, deskripsi, waktu_mulai, kategori, lokasi, is_active, is_recurring, hari_dalam_minggu, menit_sebelumnya, android_id } = req.body;
    
    if (!judul || !waktu_mulai || android_id === undefined) {
      return res.status(400).json({ success: false, message: 'Judul, waktu_mulai, android_id wajib.' });
    }

    const existing = await sql`SELECT * FROM jadwal WHERE user_id = ${req.user.id} AND android_id = ${android_id}`;
    if (existing.rows.length > 0) {
      // Kembalikan status 409 Conflict dengan data jadwal yang sudah ada
      return res.status(409).json({ 
        success: false, 
        message: 'Jadwal dengan ID ini sudah ada.',
        data: existing.rows[0]
      });
    }

    const result = await sql`
      INSERT INTO jadwal (user_id, android_id, judul, deskripsi, waktu_mulai, kategori, lokasi, is_active, is_recurring, hari_dalam_minggu, menit_sebelumnya)
      VALUES (${req.user.id}, ${android_id}, ${judul}, ${deskripsi || null}, ${waktu_mulai}, ${kategori || null}, ${lokasi || null}, ${is_active !== undefined ? is_active : true}, ${is_recurring || false}, ${hari_dalam_minggu || 0}, ${menit_sebelumnya || 0})
      RETURNING *
    `;

    res.status(201).json({ success: true, message: 'Jadwal ditambahkan', data: result.rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal simpan jadwal.', error: error.message });
  }
});

// 5. Update Jadwal - mendukung field lokasi dan is_active (snake_case)
app.put('/api/jadwal/:android_id', authenticateToken, async (req, res) => {
  try {
    const android_id = parseInt(req.params.android_id);
    const { judul, deskripsi, waktu_mulai, kategori, lokasi, is_active, is_recurring, hari_dalam_minggu, menit_sebelumnya } = req.body;

    const check = await sql`SELECT * FROM jadwal WHERE user_id = ${req.user.id} AND android_id = ${android_id}`;
    if (check.rows.length === 0) return res.status(404).json({ success: false, message: 'Jadwal tidak ditemukan.' });

    const row = check.rows[0];
    const result = await sql`
      UPDATE jadwal SET
        judul = ${judul || row.judul},
        deskripsi = ${deskripsi !== undefined ? deskripsi : row.deskripsi},
        waktu_mulai = ${waktu_mulai || row.waktu_mulai},
        kategori = ${kategori !== undefined ? kategori : row.kategori},
        lokasi = ${lokasi !== undefined ? lokasi : row.lokasi},
        is_active = ${is_active !== undefined ? is_active : row.is_active},
        is_recurring = ${is_recurring !== undefined ? is_recurring : row.is_recurring},
        hari_dalam_minggu = ${hari_dalam_minggu !== undefined ? hari_dalam_minggu : row.hari_dalam_minggu},
        menit_sebelumnya = ${menit_sebelumnya !== undefined ? menit_sebelumnya : row.menit_sebelumnya},
        updated_at = NOW()
      WHERE user_id = ${req.user.id} AND android_id = ${android_id}
      RETURNING *
    `;

    res.json({ success: true, message: 'Jadwal diupdate', data: result.rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal update jadwal.', error: error.message });
  }
});

// 6. Delete Jadwal
app.delete('/api/jadwal/:android_id', authenticateToken, async (req, res) => {
  try {
    const android_id = parseInt(req.params.android_id);
    const result = await sql`DELETE FROM jadwal WHERE user_id = ${req.user.id} AND android_id = ${android_id} RETURNING *`;

    if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Jadwal tidak ditemukan.' });

    res.json({ success: true, message: 'Jadwal dihapus', data: result.rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal hapus jadwal.', error: error.message });
  }
});

// 7. User Profile - endpoint baru untuk mengambil detail profil user dengan last_sync
app.get('/api/user/profile', authenticateToken, async (req, res) => {
  try {
    const result = await sql`SELECT id, email, name, full_name, verified_status, created_at FROM users WHERE id = ${req.user.id}`;
    
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User tidak ditemukan.' });
    }

    // Ambil updated_at terbaru dari tabel jadwal untuk last_sync
    const syncResult = await sql`SELECT MAX(updated_at) as last_sync FROM jadwal WHERE user_id = ${req.user.id}`;
    const lastSync = syncResult.rows[0]?.last_sync || null;

    const user = result.rows[0];
    res.json({ 
      success: true, 
      data: {
        id: user.id,
        email: user.email,
        full_name: user.full_name || user.name,
        verified_status: user.verified_status || false,
        created_at: user.created_at,
        last_sync: lastSync
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal ambil profil user.', error: error.message });
  }
});

// 8. Logout - endpoint baru untuk blacklist token JWT
app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader ? authHeader.split(' ')[1] : null;
    
    if (token) {
      // Tambahkan token ke blacklist (dalam produksi, gunakan Redis dengan TTL)
      tokenBlacklist.add(token);
      
      // Opsional: Set timeout untuk menghapus token dari blacklist setelah expire
      // Dalam produksi, gunakan Redis EXPIRE
      setTimeout(() => {
        tokenBlacklist.delete(token);
      }, 7 * 24 * 60 * 60 * 1000); // 7 hari (sesuai expiresIn token)
    }

    res.json({ success: true, message: 'Logout berhasil. Token telah diblacklist.' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal logout.', error: error.message });
  }
});

// Export untuk Vercel Serverless
export default app;
