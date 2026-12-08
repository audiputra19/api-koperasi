import { Router } from "express";
import {
    getDataKaryawanController,
    getPinjamanController,
    inputPinjamanController,
    statusPinjamanController,
    tanggalAccPinjamanController,
    updatePinjamanController,
} from "../controllers/pinjamanController";

const pinjamanRouter = Router();

pinjamanRouter.post("/get-pinjaman", getPinjamanController);
pinjamanRouter.post("/input-pinjaman", inputPinjamanController);
pinjamanRouter.post("/status-pinjaman", statusPinjamanController);
pinjamanRouter.post("/update-pinjaman", updatePinjamanController);
pinjamanRouter.post("/tanggal-acc-pinjaman", tanggalAccPinjamanController);
pinjamanRouter.post("/get-data-karyawan", getDataKaryawanController);

export default pinjamanRouter;
