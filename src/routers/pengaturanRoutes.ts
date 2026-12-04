import { Router } from "express";
import { getPengaturanController, inputPengaturanController } from "../controllers/pengaturanController";

const pengaturanRouter = Router();

pengaturanRouter.post("/get-pengaturan", getPengaturanController);
pengaturanRouter.post("/input-pengaturan", inputPengaturanController);

export default pengaturanRouter;
