import { Router } from "express";
import auth from "../middlewares/auth.js";
import Expediente from "../models/Expediente.js";
import TransferNotification from "../models/TransferNotification.js";
import User from "../models/User.js";
import mongoose from "mongoose";

const router = Router();

/* ================= CONFIG ================= */

const systemConfigSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  value: mongoose.Schema.Types.Mixed,
});

const SystemConfig =
  mongoose.models.SystemConfig ||
  mongoose.model("SystemConfig", systemConfigSchema);

/* ================= ROTACIÓN ================= */

async function getNextConciliador() {
  const conciliadores = await User.find({
    role: "user",
    area: "conciliacion",
  }).sort({ _id: 1 });

  if (conciliadores.length === 0) {
    throw new Error("No hay conciliadores disponibles");
  }

  let config = await SystemConfig.findOne({
    key: "ultimoConciliadorIndex",
  });

  if (!config) {
    config = new SystemConfig({
      key: "ultimoConciliadorIndex",
      value: 0,
    });
  }

  const currentIndex = config.value || 0;
  const conciliadorAsignado = conciliadores[currentIndex];

  config.value = (currentIndex + 1) % conciliadores.length;
  await config.save();

  return conciliadorAsignado;
}

/* ================= MIS EXPEDIENTES ================= */

router.get("/mis-expedientes", auth, async (req, res) => {
  try {
    const expedientes = await Expediente.find({
      userId: req.user._id,
    })
      .sort({ createdAt: -1 })
      .populate("userId", "name username area")
      .populate("createdBy", "name username area")
      .populate("conciliadorAsignado", "name username area");

    res.json(expedientes);
  } catch (err) {
    console.error("Error mis expedientes:", err);
    res.status(500).json({ message: "Error obteniendo mis expedientes" });
  }
});

/* ================= LISTADO ================= */

router.get("/", auth, async (req, res) => {
  try {
    const { search, area, estado, limit } = req.query;

    const role = String(req.user?.role || "").toLowerCase();
    const userArea = String(req.user?.area || "").toLowerCase();

    let filter = {};

    // 🔒 CONTROL POR ROL
    if (role !== "admin" && userArea !== "mesa_entrada") {
      filter.areaActual = userArea;
    }

    // 📍 FILTRO POR ÁREA
    if (area && area !== "all") {
      const requestedArea = String(area).toLowerCase();
      if (role === "admin" || userArea === "mesa_entrada") {
        filter.areaActual = requestedArea;
      }
    }

    // 🔍 BUSCADOR
    if (search) {
      const regex = { $regex: search, $options: "i" };
      const or = [{ nombre: regex }, { numero: regex }];

      filter = Object.keys(filter).length
        ? { $and: [filter, { $or: or }] }
        : { $or: or };
    }

    // 📊 ESTADO
    if (estado && estado !== "all") {
      if (filter.$and) filter.$and.push({ estado });
      else if (filter.$or)
        filter = { $and: [{ $or: filter.$or }, { estado }] };
      else filter.estado = estado;
    }

    let query = Expediente.find(filter)
      .populate("userId", "name username area")
      .populate("createdBy", "name username area")
      .populate("conciliadorAsignado", "name username area")
      .sort({ createdAt: -1 });

    const limitNumber = Math.min(Number(limit) || 0, 50);
    if (limitNumber > 0) query = query.limit(limitNumber);

    const expedientes = await query;

    res.json(expedientes);
  } catch (error) {
    console.error("❌ Error GET /expedientes:", error);
    res.status(500).json({ message: "Error del servidor" });
  }
});

/* ================= DESTRUCCIÓN ================= */

router.post("/:id/destruccion", auth, async (req, res) => {
  try {
    const { motivo } = req.body;

    const expediente = await Expediente.findById(req.params.id);

    if (!expediente) {
      return res.status(404).json({ msg: "Expediente no encontrado" });
    }

    // 🔒 SOLO ARCHIVO (CORREGIDO)
    if (req.user.area !== "archivo") {
      return res.status(403).json({ msg: "No autorizado" });
    }

    // 🚫 evitar duplicados
    if (expediente.estado === "DESTRUCCION") {
      return res.status(400).json({ msg: "Ya está en destrucción" });
    }

    expediente.estado = "DESTRUCCION";
    expediente.areaActual = "archivo"; // 🔥 se mantiene en archivo

    await expediente.save();

    await TransferNotification.create({
      expedienteId: expediente._id,
      fromUserId: req.user._id,
      toArea: "archivo",
      message: motivo || "Expediente enviado a destrucción",
      status: "pending",
    });

    res.json({ msg: "Expediente enviado a destrucción" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ msg: "Error del servidor" });
  }
});

/* ================= CREAR ================= */

router.post("/", auth, async (req, res) => {
  try {
    const {
      numero,
      nombre,
      denunciante,
      denunciado,
      escritos,
      caratula,
      caratulaType,
      descripcion,
      estado,
      prioridad,
      articulo,
      localidad,
      usuarioAsignado,
    } = req.body;

    const exists = await Expediente.findOne({ numero });
    if (exists) {
      return res.status(400).json({
        message: "El número de expediente ya existe",
      });
    }

    let conciliador;

    if (usuarioAsignado) {
      conciliador = await User.findById(usuarioAsignado);
      if (!conciliador) {
        return res.status(404).json({
          message: "Conciliador no encontrado",
        });
      }
    } else {
      conciliador = await getNextConciliador();
    }

    const expediente = new Expediente({
      numero,
      nombre,
      denunciante,
      denunciado,
      escritos,
      caratula,
      caratulaType,
      descripcion,
      estado,
      prioridad,
      articulo,
      localidad,
      createdBy: req.user._id,
      userId: conciliador._id,
      conciliadorAsignado: conciliador._id,
      areaActual: "conciliacion",
    });

    await expediente.save();

    await TransferNotification.create({
      expedienteId: expediente._id,
      fromUserId: req.user._id,
      toUserId: conciliador._id,
      toArea: "conciliacion",
      message: `Expediente asignado: ${expediente.numero}`,
      status: "pending",
    });

    res.status(201).json({
      expediente,
      message: `Expediente asignado a ${conciliador.name}`,
    });
  } catch (error) {
    console.error("💥 Error al crear expediente:", error);
    res.status(500).json({
      message: "Error al crear expediente",
      error: error.message,
    });
  }
});

/* ================= ACTUALIZAR ESTADO ================= */

router.put("/:id/estado", auth, async (req, res) => {
  try {
    const { estado } = req.body;

    const expediente = await Expediente.findById(req.params.id);

    if (!expediente) {
      return res.status(404).json({ msg: "No encontrado" });
    }

    // 🔒 BLOQUEO
    if (expediente.estado === "DESTRUCCION") {
      return res.status(403).json({
        msg: "Expediente en destrucción (solo lectura)",
      });
    }

    expediente.estado = estado;

    await expediente.save();

    res.json(expediente);
  } catch (err) {
    res.status(500).json({ msg: err.message });
  }
});

/* ================= GET POR ID ================= */

router.get("/:id", auth, async (req, res) => {
  try {
    const expediente = await Expediente.findById(req.params.id);

    if (!expediente) {
      return res.status(404).json({
        message: "Expediente no encontrado",
      });
    }

    res.json(expediente);
  } catch (error) {
    console.error("❌ Error GET /expedientes/:id:", error.message);
    res.status(500).json({ message: "Error del servidor" });
  }
});

/* ================= HISTORIAL ================= */

router.get("/:id/history", auth, async (req, res) => {
  res.json([]);
});

export default router;