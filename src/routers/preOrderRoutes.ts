import { Router } from "express";
import {
    batalPesananPreOrderController,
    deletePreOrderController,
    getPesananPreOrderController,
    getPreOrderController,
    inputPesananPreOrderController,
    inputPreOrderController,
    statusPreOrderController,
} from "../controllers/preOrderController";

const preOrderRouter = Router();

preOrderRouter.post("/get-preorder", getPreOrderController);
preOrderRouter.post("/input-preorder", inputPreOrderController);
preOrderRouter.post("/status-preorder", statusPreOrderController);
preOrderRouter.post("/delete-preorder", deletePreOrderController);
preOrderRouter.post("/get-pesanan-preorder", getPesananPreOrderController);
preOrderRouter.post("/input-pesanan-preorder", inputPesananPreOrderController);
preOrderRouter.post("/batal-pesanan-preorder", batalPesananPreOrderController);

export default preOrderRouter;
