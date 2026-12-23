import jwt, { JwtPayload } from "jsonwebtoken";
import { createHash, randomBytes } from "crypto";
import { RowDataPacket } from "mysql2";
import connKopsas from "../config/db/kopsas";

// kunci tanda tangan token: JWT_SECRET kalau diisi (min. 32 karakter), selain itu dibuat sekali secara acak dan
// disimpan di tabel kunci_server, jadi server tidak perlu pengaturan tambahan & login tetap berlaku setelah restart.
let kunci: Promise<string> | null = null;
const ambilKunci = () => {
    kunci ??= (async () => {
        const env = process.env.JWT_SECRET ?? "";
        if (env.length >= 32) return env;
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS kunci_server (
                nama VARCHAR(50) NOT NULL PRIMARY KEY,
                nilai VARCHAR(255) NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        await connKopsas.query(`INSERT IGNORE INTO kunci_server (nama, nilai) VALUES ('jwt', ?)`, [randomBytes(48).toString("hex")]);
        const [rows] = await connKopsas.query<RowDataPacket[]>(`SELECT nilai FROM kunci_server WHERE nama = 'jwt'`);
        const nilai = String(rows[0]?.nilai ?? "");
        if (nilai.length < 32) throw new Error("Kunci token tidak tersedia");
        return nilai;
    })().catch((error) => {
        kunci = null;
        throw error;
    });
    return kunci;
};

// sidik password: password diganti → token lama tidak berlaku lagi
export const sidikPassword = (hash: string | null | undefined) =>
    createHash("sha256").update(String(hash ?? "")).digest("hex").slice(0, 16);

// sedikit lebih lama dari sesi login di aplikasi (1 hari), agar token tidak habis lebih dulu
export async function generateToken(payload: object) {
    return jwt.sign(payload, await ambilKunci(), { algorithm: "HS256", expiresIn: "25h" });
}

// null = token tidak sah / habis. Error lain (mis. database mati) dilempar.
export async function verifyToken(token: string): Promise<JwtPayload | null> {
    const rahasia = await ambilKunci();
    try {
        const isi = jwt.verify(token, rahasia, { algorithms: ["HS256"] });
        return typeof isi === "string" ? null : isi;
    } catch {
        return null;
    }
}
