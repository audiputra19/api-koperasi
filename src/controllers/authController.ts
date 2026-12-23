import { Request, Response } from "express";
import { CustomRequest } from "../types/customRequest";
import bcrypt from "bcryptjs";
import { generateToken, sidikPassword } from "../utils/jwt";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import { User } from "../interfaces/users";

export const loginController = async (req: Request, res: Response) => {
    const { idAdmin, password } = req.body;

    try {
        if (typeof idAdmin !== "string" || typeof password !== "string" || !idAdmin || !password) {
            return res.status(400).json({ message: 'Form wajib diisi!' });
        }

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT id, password, role, NM_LKP AS nama 
            FROM users 
            INNER JOIN payroll_new.dt_karyawan ON users.id = dt_karyawan.ID_KAR
            WHERE id = ?`,
            [idAdmin]
        );
        const user = rows[0] as User | undefined;
        // id harus persis (MySQL menganggap "12abc" = 12 pada kolom angka)
        const cocok = !!user?.password && String(user.id) === idAdmin && await bcrypt.compare(password, user.password);
        if (!user || !cocok) return res.status(401).json({ message: 'ID atau password salah.' });

        const token = await generateToken({
            id: user.id,
            nama: user.nama,
            role: user.role,
            v: sidikPassword(user.password)
        });

        res.status(200).json({ 
            data: {
              token
            },
            message: 'Login berhasil'  
        });
    } catch (error) {
        console.error("Login error:", error);
        res.status(500).json({ message: 'terjadi kesalahan pada server' });
    }
}

export const me = (req: CustomRequest, res: Response) => res.status(200).json({ user: req.user });
