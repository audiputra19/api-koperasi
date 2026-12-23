import { Request, Response } from "express";
import connPayroll from "../config/db/payroll";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { Pelanggan } from "../interfaces/pelanggan";
import connKopsas from "../config/db/kopsas";
import moment from "moment-timezone";
import bcrypt from "bcrypt";
import { CustomRequest, UserLogin } from "../types/customRequest";
import { cekIzin } from "./pengaturanController";
import { hapusCacheUser } from "../middlewares/authMiddleware";

export const getPelangganController = async (req: Request, res: Response) => {
    const { userId } = req.body;

    try {
        let pelanggan: Pelanggan[];

        if (userId) {
            // Anggota
            const [rowsPayroll] = await connPayroll.query<RowDataPacket[]>(
                `SELECT dt_karyawan.ID_KAR as kode, 
                    dt_karyawan.NM_LKP as nama, 
                    pelanggan.id_kategori as idKategori, 
                    pelanggan.limit_belanja as limitBelanja,
                    pelanggan.kredit,
                    users.role,
                    CASE WHEN users.password IS NOT NULL THEN true ELSE false END as hasPassword,
                    'karyawan' as sumber
                FROM payroll_new.dt_karyawan
                LEFT JOIN kopsa.pelanggan ON pelanggan.kode = dt_karyawan.ID_KAR
                LEFT JOIN kopsa.users ON users.id = dt_karyawan.ID_KAR
                WHERE dt_karyawan.OFF <> '1'
                AND dt_karyawan.ID_KAR = ?
                ORDER BY dt_karyawan.NM_LKP`, [userId]
            );

            pelanggan = rowsPayroll as Pelanggan[];
        } else {
            // Admin/Kasir/Pengawas: semua karyawan + semua pelanggan umum
            const [rowsPayroll] = await connPayroll.query<RowDataPacket[]>(
                `SELECT dt_karyawan.ID_KAR as kode, 
                    dt_karyawan.NM_LKP as nama, 
                    pelanggan.id_kategori as idKategori, 
                    pelanggan.limit_belanja as limitBelanja,
                    pelanggan.kredit,
                    users.role,
                    CASE WHEN users.password IS NOT NULL THEN true ELSE false END as hasPassword,
                    'karyawan' as sumber
                FROM payroll_new.dt_karyawan
                LEFT JOIN kopsa.pelanggan ON pelanggan.kode = dt_karyawan.ID_KAR
                LEFT JOIN kopsa.users ON users.id = dt_karyawan.ID_KAR
                WHERE dt_karyawan.OFF <> '1'
                ORDER BY dt_karyawan.NM_LKP`
            );

            const [rowsUmum] = await connKopsas.query<RowDataPacket[]>(
                `SELECT kode, nama, limit_belanja as limitBelanja, kredit, 'umum' as sumber FROM pelanggan_umum`
            );

            pelanggan = [...rowsPayroll, ...rowsUmum] as Pelanggan[];
        }

        //console.log(pelanggan);
        res.status(200).json(pelanggan);
    } catch (error) {
        res.status(400).json({ message: "Terjadi kesalahan pada server" })
    }
}

const DAFTAR_PERAN = ["Admin", "Kasir", "Pengawas", "Anggota"];

// siapa boleh mengubah apa: Admin semua (kecuali mencabut peran sendiri, jadi selalu ada 1 Admin); izin pelanggan.kelola =
// data pelanggan & password selain akun Admin, tanpa mengubah peran; lainnya hanya password & kredit miliknya sendiri.
// Mengembalikan pesan penolakan, atau null kalau boleh.
const cekUbahPelanggan = async (user: UserLogin | undefined, body: Record<string, unknown>): Promise<string | null> => {
    if (!user) return "Anda tidak punya izin untuk tindakan ini.";
    const { role, password, kredit, limitBelanja } = body;
    const kode = String(body.kode ?? "");
    const diriSendiri = kode === user.id;
    if (!kode) return "ID pelanggan tidak valid.";
    body.kode = kode;
    if (password !== undefined && password !== null && password !== "" && (typeof password !== "string" || password.length < 6)) {
        return "Password minimal 6 karakter.";
    }

    if (user.role === "Admin") {
        if (role !== undefined && !DAFTAR_PERAN.includes(String(role))) return "Peran tidak valid.";
        return diriSendiri && role !== undefined && role !== "Admin" ? "Anda tidak bisa mengubah peran akun sendiri." : null;
    }

    if (!(await cekIzin(user.role, "pelanggan.kelola"))) {
        const [rows] = await connKopsas.query<RowDataPacket[]>(`SELECT role FROM users WHERE id = ?`, [kode]);
        const roleLama = rows[0]?.role || "Anggota";
        if (role !== undefined && role !== roleLama) return "Hanya Admin yang bisa mengubah peran pengguna.";
        if (password && !diriSendiri && roleLama === "Admin") return "Hanya Admin yang bisa mengganti password Admin.";
        return null;
    }

    if (!diriSendiri) return "Anda hanya bisa mengubah akun sendiri.";
    if (role !== undefined) return "Hanya Admin yang bisa mengubah peran pengguna.";
    // 0 = tanpa limit, hanya petugas yang boleh mengaturnya
    if (Number(kredit) === 1 && !(Number(limitBelanja) > 0)) return "Limit kredit wajib diisi.";
    const [rows] = await connKopsas.query<RowDataPacket[]>(`SELECT id_kategori FROM pelanggan WHERE kode = ?`, [kode]);
    if (body.idKategori !== undefined && rows[0]) body.idKategori = rows[0].id_kategori; // kategori tidak bisa diubah sendiri
    return null;
}

export const inputPelangganController = async (req: CustomRequest, res: Response) => {
    try {
        const ditolak = await cekUbahPelanggan(req.user, req.body);
        if (ditolak) return res.status(403).json({ message: ditolak });
    } catch (error) {
        console.error("Cek ubah pelanggan error:", error);
        return res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }

    const {kode, idKategori, limitBelanja, kredit, role, password} = req.body;
    const date = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

    const connection = await connKopsas.getConnection();

    try {
        let hashedPassword = "";
        if (password) {
            const saltRounds = 10;
            hashedPassword = await bcrypt.hash(password, saltRounds);
        }

        await connection.beginTransaction();

        const [rowsPelanggan] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM pelanggan WHERE kode = ?`, 
            [kode]
        );

        const hasPelangganData = idKategori !== undefined && limitBelanja !== undefined && kredit !== undefined

        if (hasPelangganData) {
            if (rowsPelanggan.length > 0) {
                await connection.query<ResultSetHeader>(
                    `UPDATE pelanggan 
                    SET id_kategori = ?, limit_belanja = ?, kredit = ?
                    WHERE kode = ?`,
                    [idKategori, limitBelanja, kredit, kode]
                );
            } else {
                await connection.query<ResultSetHeader>(
                    `INSERT INTO pelanggan (kode, id_kategori, limit_belanja, kredit, tanggal) 
                    VALUES (?, ?, ?, ?, ?)`,
                    [kode, idKategori, limitBelanja, kredit, date]
                );
            }
        }

        const [rowsUsers] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM users WHERE id = ?`, 
            [kode]
        );

        if (rowsUsers.length > 0) {
            if (password && role !== undefined) {
                await connection.query<ResultSetHeader>(
                    `UPDATE users SET password = ?, role = ? WHERE id = ?`,
                    [hashedPassword, role, kode]
                );
            } else if (password) {
                await connection.query<ResultSetHeader>(
                    `UPDATE users SET password = ? WHERE id = ?`,
                    [hashedPassword, kode]
                );
            } else if (role !== undefined) {
                await connection.query<ResultSetHeader>(
                    `UPDATE users SET role = ? WHERE id = ?`,
                    [role, kode]
                );
            }
        } else {
            if (password) {
                await connection.query<ResultSetHeader>(
                    `INSERT INTO users (id, password, role) VALUES (?, ?, ?)`,
                    [kode, hashedPassword, role ?? ""]
                );
            } else if (role !== undefined) {
                await connection.query<ResultSetHeader>(
                    `INSERT INTO users (id, role) VALUES (?, ?)`,
                    [kode, role]
                );
            }
        }

        await connection.commit();
        hapusCacheUser(kode); // peran/password baru langsung berlaku
        res.status(200).json({ message: "Pelanggan berhasil diupdate" });
    } catch (error: any) {
        await connection.rollback();
        console.error("DB Error:", error.code, error.sqlMessage);
        res.status(400).json({ message: "Terjadi kesalahan pada server" })
    } finally {
        connection.release();
    }
}

export const searchPelangganController = async (req: Request, res: Response) => {
    const search = req.query.q || '';

    if (!search) return res.json([]);

    try {
        const [rowsKaryawan] = await connPayroll.query<RowDataPacket[]>(
            `SELECT dt_karyawan.ID_KAR as kode, 
                dt_karyawan.NM_LKP as nama, 
                pelanggan.id_kategori as idKategori, 
                pelanggan.limit_belanja as limitBelanja
            FROM payroll_new.dt_karyawan
            LEFT JOIN kopsa.pelanggan ON pelanggan.kode = dt_karyawan.ID_KAR
            WHERE dt_karyawan.OFF <> '1' AND (dt_karyawan.ID_KAR LIKE ? OR dt_karyawan.NM_LKP LIKE ?)
            ORDER BY dt_karyawan.NM_LKP`,
            [`%${search}%`, `%${search}%`]
        );

        const [rowsUmum] = await connKopsas.query<RowDataPacket[]>(
            `SELECT kode, nama
            FROM pelanggan_umum
            WHERE kode LIKE ? OR nama LIKE ?
            ORDER BY nama`,
            [`%${search}%`, `%${search}%`]
        );

        // Gabungkan hasil tanpa membedakan
        const pelanggan: Pelanggan[] = [
            ...(rowsKaryawan as Pelanggan[]),
            ...(rowsUmum as Pelanggan[])
        ];

        res.status(200).json(pelanggan);
    } catch (error) {
        res.status(400).json({ message: "Terjadi kesalahan pada server" })
    }
}