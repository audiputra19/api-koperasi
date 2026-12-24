import { Router } from "express";
import { getForkisController, hapusForkisController, simpanForkisController } from "../controllers/forkisController";

const forkisRouter = Router();

forkisRouter.post("/get-forkis", getForkisController);
forkisRouter.post("/simpan-forkis", simpanForkisController);
forkisRouter.post("/hapus-forkis", hapusForkisController);

export default forkisRouter;
