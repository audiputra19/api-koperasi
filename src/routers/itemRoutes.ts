import { Router } from "express";
import { deleteItemController, getHistoryHargaItemController, getItemController, getStockItemController, inputItemController, searchItemController } from "../controllers/itemController";

const itemRouter = Router();

itemRouter.post("/get-items", getItemController);
itemRouter.post("/input-items", inputItemController);
itemRouter.get("/search-items", searchItemController);
itemRouter.post("/delete-items", deleteItemController);
itemRouter.post("/get-stock-item", getStockItemController);
itemRouter.post("/get-history-harga-item", getHistoryHargaItemController);

export default itemRouter;