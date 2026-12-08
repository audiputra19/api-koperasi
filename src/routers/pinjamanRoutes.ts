import { Router } from "express";
import {
    getPinjamanController,
    inputPinjamanController,
    statusPinjamanController,
} from "../controllers/pinjamanController";

const pinjamanRouter = Router();

pinjamanRouter.post("/get-pinjaman", getPinjamanController);
pinjamanRouter.post("/input-pinjaman", inputPinjamanController);
pinjamanRouter.post("/status-pinjaman", statusPinjamanController);

export default pinjamanRouter;
