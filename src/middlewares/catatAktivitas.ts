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
    "/input-simpanan": { modul: "Simpanan", aksi: "Input simpanan" },
    "/input-simpanan-rutin": { modul: "Simpanan", aksi: "Input setoran rutin" },
    "/update-simpanan": { modul: "Simpanan", aksi: "Ubah simpanan" },
    "/delete-simpanan": { modul: "Simpanan", aksi: "Hapus simpanan" },
    "/simpan-titipan-dana": { modul: "Titipan Dana", aksi: "Simpan titipan dana" },
    "/hapus-titipan-dana": { modul: "Titipan Dana", aksi: "Hapus titipan dana" },
    "/simpan-tagihan-pulsa": { modul: "Tagihan Pulsa", aksi: "Simpan transaksi pulsa" },
    "/hapus-tagihan-pulsa": { modul: "Tagihan Pulsa", aksi: "Hapus transaksi pulsa" },
    "/kirim-bon-payroll": { modul: "Bon Koperasi", aksi: "Kirim bon ke payroll" },
    "/hapus-bon-payroll": { modul: "Bon Koperasi", aksi: "Hapus bon di payroll" },
    "/simpan-forkis": { modul: "Forkis", aksi: "Simpan potongan Forkis" },
    "/hapus-forkis": { modul: "Forkis", aksi: "Hapus potongan Forkis" },
};

const NAMA_STATUS_PINJAMAN: Record<string, string> = { setujui: "Setujui pinjaman", tolak: "Tolak pinjaman", batal: "Batalkan pinjaman" };
const NAMA_STATUS_PO: Record<string, string> = { tutup: "Tutup pre order", buka: "Buka pre order", batal: "Batalkan pre order" };

const teks = (v: unknown) => (v === undefined || v === null || v === "" ? null : String(v));

// nama pengaturan yang mudah dibaca untuk keterangan log
const NAMA_PENGATURAN: Record<string, string> = {
    namaKoperasi: "Nama koperasi", alamat: "Alamat", telepon1: "Telepon 1", telepon2: "Telepon 2",
    pesanStruk: "Pesan struk", ukuranStruk: "Ukuran struk", tanggalResetLimit: "Tanggal reset limit belanja",
    metodeDefault: "Metode bawaan kasir", batasEditHari: "Batas edit & hapus transaksi", hariKedaluwarsa: "Peringatan kedaluwarsa",
    belanjaBuka: "Buka/tutup belanja online", pesanTutup: "Pesan belanja ditutup", jamBuka: "Jam order belanja", jamTutup: "Jam order belanja",
    hakAkses: "Hak akses", satuTabAdmin: "Satu tab Admin", daftarSatuan: "Satuan item",
    metodeAktif: "Metode bayar kasir", metodePembelianAktif: "Metode bayar pembelian",
    pinjamanTutup: "Buka/tutup pengajuan pinjaman", pesanTutupPinjaman: "Pesan pinjaman ditutup",
    batasKasbonAnggota: "Batas kasbon yang diajukan anggota sendiri",
    simpananWajibBulanan: "Simpanan wajib per bulan", jenisPulsa: "Jenis tagihan pulsa",
    ttdKoperasiNama: "Penanda tangan rekap tagihan (koperasi)", ttdKoperasiJabatan: "Penanda tangan rekap tagihan (koperasi)",
    ttdHrdNama: "Penanda tangan rekap tagihan (HRD)", ttdHrdJabatan: "Penanda tangan rekap tagihan (HRD)",
};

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
        // pengaturan yang benar-benar berubah (diisi controller) ditulis di keterangan
        const daftarBerubah: string[] = Array.isArray(res.locals.pengaturanBerubah)
            ? res.locals.pengaturanBerubah
            : b.pengaturan && typeof b.pengaturan === "object" ? Object.keys(b.pengaturan) : [];
        const kunciPengaturan = req.path === "/input-pengaturan" && daftarBerubah.length > 0
            ? `Diubah: ${[...new Set(daftarBerubah.map((k) => NAMA_PENGATURAN[k] ?? k))].join(", ")}` : null;
        // simpan tanpa perubahan tidak dicatat
        if (req.path === "/input-pengaturan" && daftarBerubah.length === 0) return;

        const pelanggan = (b.dataPelanggan ?? {}) as Record<string, unknown>;
        const supplier = (b.dataSupplier ?? {}) as Record<string, unknown>;
        const referensi = teks(b.idTransaksi) ?? teks(b.sonNumber) ?? teks(b.idOrder) ?? teks(b.idPesananPo)
            ?? teks(b.idPesanan) ?? teks(b.idPo) ?? teks(b.idPinjaman) ?? teks(b.idSimpanan) ?? teks(b.idPulsa) ?? teks(b.bulan) ?? teks(b.kdItem) ?? teks(b.kode) ?? teks(b.kdSupplier) ?? teks(b.kodeSupplier);
        const pihak = teks(pelanggan.namaPelanggan) ?? teks(supplier.namaSupplier) ?? teks(b.nama) ?? teks(b.judul);
        const keterangan = [pihak, kunciPengaturan, pesan].filter(Boolean).join(" · ") || null;

        void catatLog({ pengguna, role, modul: info.modul, aksi, referensi, keterangan });
    });

    next();
}
