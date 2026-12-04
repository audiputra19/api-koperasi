import { Router } from "express";
import { batalOrderController, deleteKasirController, deleteKasirDetailController, getKasirController, getKasirDetailController, getOrderController, inputKasirController, inputOrderController, updateKasirController } from "../controllers/kasirController";

const kasirRouter = Router();

kasirRouter.post('/input-kasir', inputKasirController);
kasirRouter.post('/update-kasir', updateKasirController);
kasirRouter.post('/get-kasir', getKasirController);
kasirRouter.post('/get-kasirdetail', getKasirDetailController);
kasirRouter.post('/delete-kasir', deleteKasirController);
kasirRouter.post('/delete-kasirdetail', deleteKasirDetailController);
kasirRouter.post('/input-order', inputOrderController);
kasirRouter.post('/get-order', getOrderController);
kasirRouter.post('/batal-order', batalOrderController);

export default kasirRouter;