import dotenv from "dotenv";
dotenv.config();
import express, { Request, Response } from "express";
import authRouter from "./routers/authRoutes";
import cors from "cors";
import supplierRouter from "./routers/supplierRoutes";
import pelangganRouter from "./routers/pelangganRoutes";
import itemRouter from "./routers/itemRoutes";
import kasirRouter from "./routers/kasirRoutes";
import PembelianRouter from "./routers/pembellianRoutes";
import laporanRouter from "./routers/laporanRoutes";
import dashboardRouter from "./routers/dashboardRoutes";
import hakAksesRouter from "./routers/hakAksesRoutes";
import sonRouter from "./routers/sonRoutes";
import preOrderRouter from "./routers/preOrderRoutes";
import pengaturanRouter from "./routers/pengaturanRoutes";
import pinjamanRouter from "./routers/pinjamanRoutes";
import simpananRouter from "./routers/simpananRoutes";
import titipanDanaRouter from "./routers/titipanDanaRoutes";
import bonPayrollRouter from "./routers/bonPayrollRoutes";
import forkisRouter from "./routers/forkisRoutes";
import { catatAktivitas } from "./middlewares/catatAktivitas";
import { wajibLogin } from "./middlewares/authMiddleware";

const app = express();

app.use(cors({
    origin: [
        'https://koperasi-next-app.vercel.app',
        'http://localhost:3000'
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Pengguna', 'X-Role']
}));

app.use(express.json());
// semua endpoint wajib login & sesuai izin (daftar aturan di authMiddleware)
app.use(wajibLogin);
// log aktivitas (siapa mengubah/menghapus apa), dilihat Admin di Pengaturan → Log Aktivitas
app.use(catatAktivitas);
app.use("/auth", authRouter);
app.use("/", supplierRouter);
app.use("/", pelangganRouter);
app.use("/", itemRouter);
app.use("/", kasirRouter);
app.use("/", PembelianRouter);
app.use("/", laporanRouter);
app.use("/", dashboardRouter);
app.use("/", hakAksesRouter);
app.use("/", sonRouter);
app.use("/", preOrderRouter);
app.use("/", pengaturanRouter);
app.use("/", pinjamanRouter);
app.use("/", simpananRouter);
app.use("/", titipanDanaRouter);
app.use("/", bonPayrollRouter);
app.use("/", forkisRouter);

app.get("/", (req: Request, res: Response) => {
    res.send("welcome");
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
});