import { Router } from "express";
import { getLogoController, getPengaturanController, inputLogoController, inputPengaturanController } from "../controllers/pengaturanController";
import { getLogAktivitasController } from "../controllers/logAktivitasController";

const pengaturanRouter = Router();

pengaturanRouter.post("/get-pengaturan", getPengaturanController);
pengaturanRouter.post("/input-pengaturan", inputPengaturanController);
pengaturanRouter.post("/get-logo", getLogoController);
pengaturanRouter.post("/input-logo", inputLogoController);
pengaturanRouter.post("/get-log-aktivitas", getLogAktivitasController);

export default pengaturanRouter;
