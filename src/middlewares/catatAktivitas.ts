import { NextFunction, Request, Response } from "express";
import { catatLog } from "../controllers/logAktivitasController";

// endpoint yang mengubah data → modul & nama aksi di log aktivitas (menu Pengaturan → Log Aktivitas)
const DAFTAR_AKTIVITAS: Record<string, { modul: string; aksi: string }> = {
    "/input-kasir": { modul: "Penjualan", aksi: "Simpan penjualan" },
    "/update-kasir": { modul: "Penjualan", aksi: "Ubah penjualan" },
    "/delete-kasir": { modul: "Penjualan", aksi: "Hapus penjualan" },
    "/input-order": { modul: "Order Belanja", aksi: "Kirim order" },
    "/batal-order": { modul: "Order Belanja", aksi: "Batalkan order" },
    "/input-pembelian": { modul: "Pembelian", aksi: "Simpan pembelian" },
    "/update-pembelian": { modul: "Pembelian", aksi: "Ubah pembelian" },
    "/delete-pembelian": { modul: "Pembelian", aksi: "Hapus pembelian" },
    "/input-hargaitem": { modul: "Item", aksi: "Ubah harga item" },
    "/input-son": { modul: "SON", aksi: "Simpan SON" },
    "/update-son": { modul: "SON", aksi: "Ubah SON" },
    "/delete-son": { modul: "SON", aksi: "Hapus SON" },
    "/input-items": { modul: "Item", aksi: "Simpan item" },
    "/delete-items": { modul: "Item", aksi: "Hapus item" },
    "/input-supplier": { modul: "Supplier", aksi: "Simpan supplier" },
    "/input-pelanggan": { modul: "Pelanggan", aksi: "Ubah pelanggan / pengguna" },
    "/input-preorder": { modul: "Pre Order", aksi: "Simpan pre order" },
    "/status-preorder": { modul: "Pre Order", aksi: "Ubah status pre order" },
    "/delete-preorder": { modul: "Pre Order", aksi: "Hapus pre order" },
    "/input-pesanan-preorder": { modul: "Pre Order", aksi: "Isi pesanan pre order" },
    "/batal-pesanan-preorder": { modul: "Pre Order", aksi: "Batalkan pesanan pre order" },
    "/input-pengaturan": { modul: "Pengaturan", aksi: "Ubah pengaturan" },
    "/input-logo": { modul: "Pengaturan", aksi: "Ganti logo" },
    "/input-pinjaman": { modul: "Pinjaman", aksi: "Ajukan pinjaman" },
    "/status-pinjaman": { modul: "Pinjaman", aksi: "Ubah status pinjaman" },
    "/update-pinjaman": { modul: "Pinjaman", aksi: "Ubah pengajuan pinjaman" },
    "/tanggal-acc-pinjaman": { modul: "Pinjaman", aksi: "Ubah tanggal acc pinjaman" },
};

const NAMA_STATUS_PINJAMAN: Record<string, string> = { setujui: "Setujui pinjaman", tolak: "Tolak pinjaman", batal: "Batalkan pinjaman" };
const NAMA_STATUS_PO: Record<string, string> = { tutup: "Tutup pre order", buka: "Buka pre order", batal: "Batalkan pre order" };

const teks = (v: unknown) => (v === undefined || v === null || v === "" ? null : String(v));

// mencatat aktivitas yang berhasil (status 2xx) setelah respons dikirim. Isi body (mis. password) tidak disimpan,
// hanya nomor/kode yang diubah dan pesan dari server.
export function catatAktivitas(req: Request, res: Response, next: NextFunction) {
    const info = DAFTAR_AKTIVITAS[req.path];
    if (req.method !== "POST" || !info) return next();

    let pesan: string | null = null;
    const jsonAsli = res.json.bind(res);
    res.json = (body?: unknown) => {
        if (body && typeof body === "object" && "message" in body) pesan = teks((body as { message?: unknown }).message);
        return jsonAsli(body);
    };

    res.on("finish", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return;
        const b = (req.body ?? {}) as Record<string, unknown>;
        const pengguna = teks(req.headers["x-pengguna"] ? decodeURIComponent(String(req.headers["x-pengguna"])) : null)
            ?? teks(b.userBuat) ?? teks(b.userUbah) ?? teks(b.userProses) ?? teks(b.user) ?? teks(b.updatedBy);
        const role = teks(req.headers["x-role"]) ?? teks(b.role);

        let aksi = info.aksi;
        if (req.path === "/input-kasir" && b.idOrder) aksi = "Acc order jadi penjualan";
        if (req.path === "/input-kasir" && b.idPesananPo) aksi = "Proses pesanan pre order";
        if (req.path === "/status-preorder" && typeof b.aksi === "string") aksi = NAMA_STATUS_PO[b.aksi] ?? aksi;
        if (req.path === "/status-pinjaman" && typeof b.aksi === "string") aksi = NAMA_STATUS_PINJAMAN[b.aksi] ?? aksi;
        // pengaturan yang diubah ditulis di keterangan
        const kunciPengaturan = req.path === "/input-pengaturan" && b.pengaturan && typeof b.pengaturan === "object"
            ? `Bagian: ${Object.keys(b.pengaturan).join(", ")}` : null;

        const pelanggan = (b.dataPelanggan ?? {}) as Record<string, unknown>;
        const supplier = (b.dataSupplier ?? {}) as Record<string, unknown>;
        const referensi = teks(b.idTransaksi) ?? teks(b.sonNumber) ?? teks(b.idOrder) ?? teks(b.idPesananPo)
            ?? teks(b.idPesanan) ?? teks(b.idPo) ?? teks(b.idPinjaman) ?? teks(b.kdItem) ?? teks(b.kode) ?? teks(b.kdSupplier) ?? teks(b.kodeSupplier);
        const pihak = teks(pelanggan.namaPelanggan) ?? teks(supplier.namaSupplier) ?? teks(b.nama) ?? teks(b.judul);
        const keterangan = [pihak, kunciPengaturan, pesan].filter(Boolean).join(" · ") || null;

        void catatLog({ pengguna, role, modul: info.modul, aksi, referensi, keterangan });
    });

    next();
}
