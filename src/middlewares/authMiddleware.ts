import { NextFunction, Response } from "express"
import { RowDataPacket } from "mysql2";
import connKopsas from "../config/db/kopsas";
import { CustomRequest, UserLogin } from "../types/customRequest";
import { sidikPassword, verifyToken } from "../utils/jwt";
import { cekIzin } from "../controllers/pengaturanController";

const DAFTAR_ROLE = ["Admin", "Kasir", "Pengawas", "Anggota"];
type Isi = Record<string, unknown>;
// mengembalikan pesan penolakan, atau null kalau boleh. Boleh mengubah isi body (mis. dipaksa milik sendiri).
type Aturan = (user: UserLogin, body: Isi) => string | null | Promise<string | null>;

export const isPetugas = (user?: UserLogin) => !!user && user.role !== "Anggota";

const masuk: Aturan = () => null;
const petugas: Aturan = (u) => (isPetugas(u) ? null : "Anda tidak punya izin untuk data ini.");
const admin: Aturan = (u) => (u.role === "Admin" ? null : "Hanya Admin yang bisa melakukan ini.");
const izin = (aksi: string): Aturan => (u) => cekIzin(u.role, aksi);
// petugas boleh semua data; anggota dipaksa hanya miliknya sendiri
const milik = (kolom = "kdPelanggan"): Aturan => (u, b) => {
    if (!isPetugas(u)) b[kolom] = u.id;
    return null;
};
// selalu atas nama yang login (termasuk petugas)
const atasNamaSendiri: Aturan = (u, b) => {
    b.kdPelanggan = u.id;
    return null;
};
// punya izin aksi = bebas; selain itu dipaksa milik sendiri (controller memeriksa pemiliknya)
const izinAtauMilik = (aksi: string): Aturan => async (u, b) => {
    if (await cekIzin(u.role, aksi)) b.kdPelanggan = u.id;
    return null;
};
const kodePemesan = (b: Isi) => String((b.dataPelanggan as Isi | undefined)?.kodePelanggan ?? "");

// tanpa login: hanya login, pengaturan umum & logo (dipakai halaman login)
const TANPA_LOGIN = new Set(["/", "/auth/login", "/get-pengaturan", "/get-logo"]);

// SEMUA endpoint yang boleh dipakai. Endpoint baru wajib ditambahkan di sini; yang tidak terdaftar ditolak (404).
export const ATURAN: Record<string, Aturan> = {
    "/auth/me": masuk,

    // pelanggan & pengguna (siapa boleh mengubah apa dicek di inputPelangganController)
    "/get-pelanggan": milik("userId"),
    "/input-pelanggan": masuk,

    // item & supplier
    "/get-items": (u, b) => {
        if (!isPetugas(u)) delete b.sync; // sync stok berat & mengubah data
        return null;
    },
    "/input-items": (u, b) => cekIzin(u.role, b.kdItem ? "item.edit" : "item.tambah"),
    "/delete-items": izin("item.hapus"),
    "/get-stock-item": petugas,
    "/get-history-harga-item": petugas,
    "/get-supplier": petugas,
    "/input-supplier": (u, b) => cekIzin(u.role, b.kdSupp ? "supplier.edit" : "supplier.tambah"),

    // penjualan & order
    "/input-kasir": (u, b) => {
        if (b.idOrder) return cekIzin(u.role, "order.proses");
        if (b.idPesananPo) return cekIzin(u.role, "preOrder.proses");
        return petugas(u, b);
    },
    "/update-kasir": izin("penjualan.edit"),
    "/delete-kasir": izin("penjualan.hapus"),
    "/get-kasir": milik(),
    "/get-kasirdetail": milik(),
    "/input-order": (u, b) => (kodePemesan(b) === u.id ? null : "Order hanya bisa dikirim atas nama sendiri."),
    "/get-order": milik(),
    "/batal-order": izin("order.proses"),

    // pre order
    "/get-preorder": masuk,
    "/input-preorder": izin("preOrder.kelola"),
    "/status-preorder": izin("preOrder.kelola"),
    "/delete-preorder": izin("preOrder.kelola"),
    "/get-pesanan-preorder": milik(),
    "/input-pesanan-preorder": (u, b) => (kodePemesan(b) === u.id ? null : cekIzin(u.role, "preOrder.atasNama")),
    "/batal-pesanan-preorder": izinAtauMilik("preOrder.proses"),

    // pembelian & SON
    "/input-pembelian": petugas,
    "/update-pembelian": izin("pembelian.edit"),
    "/delete-pembelian": izin("pembelian.hapus"),
    "/get-pembelian": petugas,
    "/get-pembeliandetail": petugas,
    "/input-hargaitem": petugas,
    "/get-hargaitem": petugas,
    "/input-son": petugas,
    "/update-son": izin("son.edit"),
    "/delete-son": izin("son.hapus"),
    "/get-son": petugas,
    "/get-sondetail": petugas,

    // laporan & dashboard
    "/get-laporan": milik(),
    "/get-laporan-pembelian": petugas,
    "/get-total-anggota": petugas,
    "/get-total-supplier": petugas,
    "/get-total-item": petugas,
    "/get-limit-item": petugas,
    "/get-expired-item": petugas,
    "/get-populer-item": petugas,

    // pengaturan
    "/input-pengaturan": admin,
    "/input-logo": admin,
    "/get-log-aktivitas": admin,

    // pinjaman
    "/get-pinjaman": milik(),
    "/get-data-karyawan": milik("kode"),
    "/input-pinjaman": (u, b) => {
        // kasbon atas nama anggota lain (nama diambil controller dari data karyawan)
        if (b.jenis === "kasbon" && b.kdPelanggan && String(b.kdPelanggan) !== u.id) return cekIzin(u.role, "kasbon.kelola");
        b.nama = u.nama;
        return atasNamaSendiri(u, b);
    },
    // pengajuan milik orang lain: hanya kasbon dengan izin kasbon.kelola (dicek controller dari data tersimpan)
    "/update-pinjaman": atasNamaSendiri,
    "/status-pinjaman": (u, b) => (b.aksi === "batal" ? izinAtauMilik("pinjaman.proses")(u, b) : cekIzin(u.role, "pinjaman.proses")),
    "/tanggal-acc-pinjaman": izin("pinjaman.proses"),

    // simpanan & potongan gaji
    "/get-simpanan": milik(),
    "/get-saldo-simpanan": milik(),
    "/input-simpanan": izin("simpanan.kelola"),
    "/get-simpanan-rutin": petugas,
    "/input-simpanan-rutin": izin("simpanan.kelola"),
    "/update-simpanan": izin("simpanan.kelola"),
    "/delete-simpanan": izin("simpanan.kelola"),
    "/get-titipan-dana": milik(),
    "/simpan-titipan-dana": izin("titipan.kelola"),
    "/hapus-titipan-dana": izin("titipan.kelola"),
    "/get-tagihan-pulsa": milik(),
    "/simpan-tagihan-pulsa": izin("pulsa.kelola"),
    "/hapus-tagihan-pulsa": izin("pulsa.kelola"),
    "/get-bon-payroll": petugas,
    "/kirim-bon-payroll": izin("bon.kirim"),
    "/hapus-bon-payroll": izin("bon.kirim"),
    "/get-forkis": petugas,
    "/simpan-forkis": izin("forkis.kelola"),
    "/hapus-forkis": izin("forkis.kelola"),
};

// data user disimpan sebentar agar tiap request (Input Kasir/Pembelian) tidak menambah query.
// Peran/password yang diubah lewat aplikasi langsung berlaku (hapusCacheUser).
const UMUR_CACHE_MS = 60_000;
const cacheUser = new Map<string, { user: UserLogin; sidik: string; waktu: number }>();
export const hapusCacheUser = (id: unknown) => void cacheUser.delete(String(id));

const ambilUser = async (id: string) => {
    const tersimpan = cacheUser.get(id);
    if (tersimpan && Date.now() - tersimpan.waktu < UMUR_CACHE_MS) return tersimpan;
    const [rows] = await connKopsas.query<RowDataPacket[]>(
        `SELECT id, password, role, NM_LKP AS nama
        FROM users
        INNER JOIN payroll_new.dt_karyawan ON users.id = dt_karyawan.ID_KAR
        WHERE id = ?`,
        [id]
    );
    const row = rows[0];
    if (!row?.password) {
        cacheUser.delete(id);
        return null;
    }
    const data = {
        user: { id: String(row.id), nama: String(row.nama ?? ""), role: DAFTAR_ROLE.includes(row.role) ? row.role : "Anggota" },
        sidik: sidikPassword(row.password),
        waktu: Date.now(),
    };
    cacheUser.set(id, data);
    return data;
};

const PESAN_LOGIN = "Sesi login berakhir, silakan login ulang.";
// nama pencatat transaksi selalu nama yang login
const KOLOM_NAMA = ["userBuat", "userUbah", "userProses", "userInput", "user", "createdBy", "updatedBy"];

// dipasang sebelum semua router: wajib token login, lalu identitas (role, nama) di body & header diganti dari
// token, jadi yang dikirim klien tidak pernah dipercaya.
export async function wajibLogin(req: CustomRequest, res: Response, next: NextFunction) {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) req.body = {};
    if (TANPA_LOGIN.has(req.path)) return next();

    const aturan = Object.prototype.hasOwnProperty.call(ATURAN, req.path) && req.method === "POST" ? ATURAN[req.path] : null;
    if (!aturan) return res.status(404).json({ message: "Alamat tidak ditemukan." });

    try {
        const [jenis, token] = (req.headers.authorization ?? "").split(" ");
        const isi = jenis === "Bearer" && token ? await verifyToken(token) : null;
        const data = isi?.id ? await ambilUser(String(isi.id)) : null;
        if (!data || data.sidik !== isi?.v) return res.status(401).json({ message: PESAN_LOGIN });

        const user = data.user;
        const body = req.body as Isi;
        req.user = user;
        // role di /input-pelanggan = peran yang akan disimpan, bukan peran pengirim
        if (req.path !== "/input-pelanggan") body.role = user.role;
        for (const kolom of KOLOM_NAMA) if (body[kolom]) body[kolom] = user.nama;
        req.headers["x-pengguna"] = encodeURIComponent(user.nama);
        req.headers["x-role"] = user.role;

        const ditolak = await aturan(user, body);
        if (ditolak) return res.status(403).json({ message: ditolak });
    } catch (error) {
        console.error("Cek login error:", error);
        return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });
    }
    next();
}
