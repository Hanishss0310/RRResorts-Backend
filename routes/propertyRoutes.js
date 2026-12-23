const express = require("express");
const router = express.Router();
const Property = require("../Models/Property");
const AuditLog = require("../Models/AuditLog");
const City = require("../Models/City");
const Room = require("../Models/Room");
const PropertyOption = require("../Models/PropertyOption");

const DEFAULT_PROPERTY_CATEGORIES = [
  { value: "resort", label: "Luxury Resort (Shown in Resorts Catalog)", isDefault: true },
  { value: "villa", label: "Private Luxury Villa (Shown in Villas Catalog)", isDefault: true },
  { value: "cottage", label: "Estate Cottage", isDefault: true },
  { value: "luxury", label: "Luxury Estate", isDefault: true },
  { value: "lodge", label: "Eco Lodge", isDefault: true },
  { value: "renthouse", label: "Rent House / Homestay", isDefault: true }
];

const DEFAULT_PROPERTY_TYPES = [
  { value: "Luxury Resort", label: "Luxury Resort", isDefault: true },
  { value: "Mountain Resort", label: "Mountain Resort", isDefault: true },
  { value: "Private Villa", label: "Private Villa", isDefault: true },
  { value: "Forest Villa", label: "Forest Villa", isDefault: true },
  { value: "Estate Cottage", label: "Estate Cottage", isDefault: true },
  { value: "Homestay / Estate", label: "Homestay / Estate", isDefault: true }
];

async function ensureDefaultPropertyOptions() {
  try {
    const existingCount = await PropertyOption.countDocuments();
    if (existingCount === 0) {
      const seedDocs = [
        ...DEFAULT_PROPERTY_CATEGORIES.map((c) => ({ kind: "category", ...c })),
        ...DEFAULT_PROPERTY_TYPES.map((t) => ({ kind: "type", ...t }))
      ];
      for (const doc of seedDocs) {
        await PropertyOption.updateOne(
          { kind: doc.kind, value: doc.value },
          { $setOnInsert: doc },
          { upsert: true }
        ).catch(() => {});
      }
    }

    // Ensure any custom categories/types already stored on Property docs are also listed
    const [propCategories, propTypes] = await Promise.all([
      Property.distinct("category", { isDeleted: { $ne: true } }),
      Property.distinct("type", { isDeleted: { $ne: true } })
    ]);

    for (const cat of propCategories) {
      const clean = cat ? String(cat).trim().toLowerCase() : "";
      if (!clean) continue;
      await PropertyOption.updateOne(
        { kind: "category", value: clean },
        {
          $setOnInsert: {
            kind: "category",
            value: clean,
            label: clean.replace(/-/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase()),
            isDefault: false,
            active: true
          }
        },
        { upsert: true }
      ).catch(() => {});
    }

    for (const t of propTypes) {
      const clean = t ? String(t).trim() : "";
      if (!clean) continue;
      await PropertyOption.updateOne(
        { kind: "type", value: clean },
        {
          $setOnInsert: {
            kind: "type",
            value: clean,
            label: clean,
            isDefault: false,
            active: true
          }
        },
        { upsert: true }
      ).catch(() => {});
    }
  } catch (err) {
    console.warn("ensureDefaultPropertyOptions notice:", err.message);
  }
}

// Normalize rate plans within a roomType (supports both Array and legacy Object formats)
function normalizeRoomPlans(plans, fallbackPrice = 2500) {
  if (Array.isArray(plans) && plans.length > 0) {
    return plans.map((p, idx) => ({
      id: p.id || `plan_${idx + 1}`,
      name: (p.name && String(p.name).trim()) || `Plan ${idx + 1}`,
      badge: p.badge !== undefined ? String(p.badge) : "",
      price: Number(p.price ?? fallbackPrice),
      weekendPrice: p.weekendPrice !== undefined && p.weekendPrice !== null && p.weekendPrice !== "" ? Number(p.weekendPrice) : 0,
      originalPrice: Number(p.originalPrice ?? Math.round(Number(p.price ?? fallbackPrice) * 1.8)),
      cancellation: p.cancellation || "Non-Refundable",
      inclusions: Array.isArray(p.inclusions) ? p.inclusions : []
    }));
  }
  if (plans && typeof plans === "object") {
    const entries = Object.entries(plans).filter(([, val]) => val && typeof val === "object");
    if (entries.length > 0) {
      return entries.map(([key, val], idx) => ({
        id: val.id || key || `plan_${idx + 1}`,
        name: (val.name && String(val.name).trim()) || (key === "withBreakfast" ? "Room with Breakfast" : key === "roomOnly" ? "Room Only" : key),
        badge: val.badge !== undefined ? String(val.badge) : (key === "withBreakfast" ? "Breakfast" : key === "roomOnly" ? "Standard" : ""),
        price: Number(val.price ?? fallbackPrice),
        weekendPrice: val.weekendPrice !== undefined && val.weekendPrice !== null && val.weekendPrice !== "" ? Number(val.weekendPrice) : 0,
        originalPrice: Number(val.originalPrice ?? Math.round(Number(val.price ?? fallbackPrice) * 1.8)),
        cancellation: val.cancellation || "Non-Refundable",
        inclusions: Array.isArray(val.inclusions) ? val.inclusions : []
      }));
    }
  }
  return [];
}

function resolveIncomingRoomTypes(body, fallbackPrice = 2500) {
  let raw = Array.isArray(body.roomTypes) ? body.roomTypes : null;
  if ((!raw || raw.length === 0) && body.seoMetadata?.metaDescription) {
    try {
      const parsed = JSON.parse(body.seoMetadata.metaDescription);
      if (parsed && Array.isArray(parsed.roomTypes)) raw = parsed.roomTypes;
    } catch {}
  }
  if (!Array.isArray(raw)) return undefined;
  return raw.map((rt, idx) => ({
    ...rt,
    id: rt.id || `rt_${idx + 1}_${Date.now()}`,
    name: (rt.name && String(rt.name).trim()) || `Room Type ${idx + 1}`,
    plans: normalizeRoomPlans(rt.plans, fallbackPrice)
  }));
}

// GET /api/properties - Fetch all properties with flexible filters & sorting
router.get("/", async (req, res) => {
  try {
    const { search, type, category, city, active, status, featured, minPrice, maxPrice, sortBy, all, admin } = req.query;

    const query = {};

    // Exclude soft-deleted properties unless explicitly requested by admin
    const includeDeleted = req.query.includeDeleted === "true" || all === "true" || admin === "true";
    if (!includeDeleted) {
      query.isDeleted = { $ne: true };
    }

    const andConditions = [];
    if (city && city !== "all" && city !== "ALL" && city !== "All Cities") {
      const cityRegex = new RegExp(`^${city}$`, "i");
      const locRegex = new RegExp(city, "i");
      andConditions.push({ $or: [{ city: cityRegex }, { location: locRegex }] });
    }

    if (active !== undefined && active !== "" && active !== "all") {
      query.active = active === "true";
    }

    if (status && status !== "all" && status !== "ALL") {
      query.status = status;
    } else if (!all && !admin) {
      // By default for public users, only show published properties that are active
      query.status = { $in: ["published", "active"] };
      query.active = { $ne: false };
    }

    if (category && category !== "all" && category !== "ALL") {
      query.category = category.toLowerCase();
    }

    if (type && type !== "All" && type !== "All Types" && type !== "all") {
      query.type = new RegExp(`^${type}$`, "i");
    }

    if (featured !== undefined && featured !== "") {
      query.featured = featured === "true";
    }

    if (search) {
      const regex = new RegExp(search, "i");
      andConditions.push({ $or: [{ name: regex }, { location: regex }, { description: regex }, { subtitle: regex }, { slug: regex }] });
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    if (minPrice || maxPrice) {
      query.pricePerNight = {};
      if (minPrice) query.pricePerNight.$gte = Number(minPrice);
      if (maxPrice) query.pricePerNight.$lte = Number(maxPrice);
    }

    let sortOption = { rating: -1, createdAt: -1 };
    if (sortBy === "price_asc") sortOption = { pricePerNight: 1 };
    else if (sortBy === "price_desc") sortOption = { pricePerNight: -1 };
    else if (sortBy === "rating") sortOption = { rating: -1 };
    else if (sortBy === "newest") sortOption = { createdAt: -1 };

    const properties = await Property.find(query).sort(sortOption);

    return res.status(200).json({
      success: true,
      count: properties.length,
      data: properties
    });
  } catch (err) {
    console.error("Fetch properties error:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to retrieve properties" });
  }
});

// GET /api/properties/options - Fetch all saved categories & accommodation types
router.get("/options", async (req, res) => {
  try {
    await ensureDefaultPropertyOptions();
    const [categories, types] = await Promise.all([
      PropertyOption.find({ kind: "category", active: true }).sort({ isDefault: -1, createdAt: 1 }),
      PropertyOption.find({ kind: "type", active: true }).sort({ isDefault: -1, createdAt: 1 })
    ]);
    return res.status(200).json({
      success: true,
      data: { categories, types }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to fetch property options" });
  }
});

// POST /api/properties/options - Create permanent property category or accommodation type
router.post("/options", async (req, res) => {
  try {
    const { kind, label, value } = req.body;
    if (!["category", "type"].includes(kind)) {
      return res.status(400).json({ success: false, message: "Invalid option kind. Expected 'category' or 'type'." });
    }
    const cleanLabel = String(label || value || "").trim();
    if (!cleanLabel) {
      return res.status(400).json({ success: false, message: `${kind === "category" ? "Category" : "Accommodation type"} name is required.` });
    }

    const cleanValue =
      kind === "category"
        ? String(value || cleanLabel)
            .toLowerCase()
            .trim()
            .replace(/[^\w\s-]/g, "")
            .replace(/[\s_]+/g, "-")
            .replace(/^-+|-+$/g, "")
        : String(value || cleanLabel).trim();

    if (!cleanValue) {
      return res.status(400).json({ success: false, message: "Please provide a valid alphanumeric name." });
    }

    const existing = await PropertyOption.findOne({
      kind,
      $or: [
        { value: new RegExp(`^${cleanValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        { label: new RegExp(`^${cleanLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }
      ]
    });

    if (existing) {
      if (!existing.active) {
        existing.active = true;
        existing.label = cleanLabel;
        await existing.save();
      }
      return res.status(200).json({
        success: true,
        message: "Option already exists.",
        data: existing
      });
    }

    const created = await PropertyOption.create({
      kind,
      value: cleanValue,
      label: cleanLabel,
      isDefault: false,
      active: true
    });

    return res.status(201).json({
      success: true,
      message: `${kind === "category" ? "Property Category" : "Accommodation Type"} saved permanently.`,
      data: created
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to save property option" });
  }
});

// DELETE /api/properties/options/:optionId - Delete a saved property category or accommodation type
router.delete("/options/:optionId", async (req, res) => {
  try {
    const { optionId } = req.params;
    const deleted = await PropertyOption.findByIdAndDelete(optionId);
    if (!deleted) {
      return res.status(404).json({ success: false, message: "Property option not found." });
    }
    return res.status(200).json({
      success: true,
      message: `${deleted.kind === "category" ? "Category" : "Accommodation type"} "${deleted.label}" deleted permanently.`,
      data: deleted
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to delete property option" });
  }
});

// GET /api/properties/types - Fetch all distinct property types
router.get("/types", async (req, res) => {
  try {
    const types = await Property.distinct("type", { isDeleted: { $ne: true } });
    return res.status(200).json({ success: true, data: types });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to fetch property types" });
  }
});

// GET /api/properties/category/:category - Fetch properties by category (villas, resorts, etc.)
router.get("/category/:category", async (req, res) => {
  try {
    const { category } = req.params;
    const properties = await Property.find({
      category: category.toLowerCase(),
      isDeleted: { $ne: true },
      status: { $in: ["published", "active"] },
      active: { $ne: false }
    }).sort({ rating: -1 });

    return res.status(200).json({
      success: true,
      count: properties.length,
      data: properties
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to fetch properties by category" });
  }
});

// GET /api/properties/:id - Fetch single property by slug, propertyId, or Mongo _id
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    let property = null;

    if (id.match(/^[0-9a-fA-F]{24}$/)) {
      property = await Property.findById(id);
    }

    if (!property) {
      property = await Property.findOne({
        $or: [
          { slug: id.toLowerCase() },
          { propertyId: id },
          { propertyId: id.toUpperCase() },
          { name: new RegExp(`^${id}$`, "i") }
        ]
      });
    }

    if (!property) {
      return res.status(404).json({ success: false, message: `Property not found with ID or slug: ${id}` });
    }

    const rooms = await Room.find({ propertyId: property.propertyId }).sort({ roomNumber: 1 });
    const propertyObj = property.toObject();
    propertyObj.rooms = rooms;
    // Hydrate roomTypes from seoMetadata if native roomTypes is empty
    if (!Array.isArray(propertyObj.roomTypes) || propertyObj.roomTypes.length === 0) {
      const fallbackRoomTypes = resolveIncomingRoomTypes(propertyObj, propertyObj.basePrice || propertyObj.pricePerNight || 2500);
      if (fallbackRoomTypes && fallbackRoomTypes.length > 0) {
        propertyObj.roomTypes = fallbackRoomTypes;
      }
    }

    return res.status(200).json({
      success: true,
      data: propertyObj
    });
  } catch (err) {
    console.error("Fetch property error:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to retrieve property details" });
  }
});

// POST /api/properties - Create new property
router.post("/", async (req, res) => {
  try {
    const body = req.body;

    if (!body.name || !body.location) {
      return res.status(400).json({
        success: false,
        message: "Property name and location address are mandatory."
      });
    }

    let propertyId = body.propertyId;
    if (!propertyId || (await Property.findOne({ propertyId }))) {
      const count = await Property.countDocuments();
      propertyId = `PROP-${String(count + 1).padStart(2, "0")}`;
      if (await Property.findOne({ propertyId })) {
        propertyId = `PROP-${Date.now().toString().slice(-4)}`;
      }
    }

    const explicitRawSlug = body.slug !== undefined && body.slug !== null ? String(body.slug).trim() : "";
    let slug;
    if (explicitRawSlug) {
      slug = Property.toSlug(explicitRawSlug);
      if (!slug) {
        return res.status(400).json({
          success: false,
          message: "Provided slug is invalid. Use alphanumeric characters and hyphens."
        });
      }
      const existingBySlug = await Property.findOne({ slug }).select("_id propertyId slug").lean();
      if (existingBySlug) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_SLUG",
          message: `A property with slug "${slug}" already exists.`
        });
      }
    } else {
      slug = await Property.generateUniqueSlug(body.name || propertyId);
    }

    const basePrice = Number(body.basePrice || body.pricePerNight || 2500);
    const pricePerNight = Number(body.pricePerNight || body.basePrice || basePrice);

    const cityName = (body.city && String(body.city).trim()) || "Madikeri";
    const citySlug = cityName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    try {
      await City.findOneAndUpdate(
        { name: new RegExp(`^${cityName}$`, "i") },
        { $setOnInsert: { name: cityName, slug: citySlug, state: "Karnataka", active: true } },
        { upsert: true }
      );
    } catch {}

    const coverImage = body.image || (Array.isArray(body.gallery) && body.gallery.length > 0 ? body.gallery[0] : "");
    const gallery = Array.isArray(body.gallery) && body.gallery.length > 0
      ? body.gallery
      : (coverImage ? [coverImage] : []);

    const normalizedRoomTypes = resolveIncomingRoomTypes(body, basePrice);

    const newProperty = new Property({
      ...body,
      propertyId,
      slug,
      city: cityName,
      image: coverImage,
      gallery,
      ...(normalizedRoomTypes !== undefined ? { roomTypes: normalizedRoomTypes } : {}),
      basePrice,
      pricePerNight,
      includedGuests: Number(body.includedGuests || 2),
      maxOccupancy: Number(body.maxOccupancy || 5),
      maxAdults: Number(body.maxAdults || 4),
      maxChildren: Number(body.maxChildren || 3),
      additionalAdultPrice: Number(body.additionalAdultPrice !== undefined ? body.additionalAdultPrice : 500),
      additionalChildPrice: Number(body.additionalChildPrice !== undefined ? body.additionalChildPrice : 300),
      extraBedPrice: Number(body.extraBedPrice !== undefined ? body.extraBedPrice : 400),
      extraBedAllowed: body.extraBedAllowed !== false,
      weekendPrice: Number(body.weekendPrice || 0),
      seasonalPrice: Number(body.seasonalPrice || 0),
      gstType: body.gstType || "standard",
      gstAmount: body.gstAmount !== undefined && body.gstAmount !== null ? Number(body.gstAmount) : 0,
      gstPercentage: body.gstPercentage !== undefined && body.gstPercentage !== null && body.gstPercentage !== "" ? Number(body.gstPercentage) : null,
      rating: body.rating || 5.0,
      active: body.active !== undefined ? Boolean(body.active) : true,
      isPublished: body.status !== "draft" && body.status !== "unpublished",
      status: body.status || "published",
      isDeleted: false
    });

    await newProperty.save();

    // Create and link associated Room records if passed
    if (body.rooms && Array.isArray(body.rooms) && body.rooms.length > 0) {
      const createdRooms = [];
      for (const rm of body.rooms) {
        const roomNum = String(rm.roomNumber || rm.number || "").trim();
        if (!roomNum) continue;
        const roomId = rm.roomId || `RM-${newProperty.propertyId}-${roomNum}`;
        const savedRoom = await Room.findOneAndUpdate(
          { roomId },
          {
            roomId,
            roomNumber: roomNum,
            propertyId: newProperty.propertyId,
            propertyName: newProperty.name,
            type: rm.type || rm.roomType || newProperty.roomType || "Luxury Suite",
            price: Number(rm.price || newProperty.basePrice || newProperty.pricePerNight),
            capacity: Number(rm.capacity || newProperty.maxOccupancy || 2),
            floor: rm.floor || "Ground",
            status: rm.status || "Available",
            amenities: rm.amenities || newProperty.amenities || []
          },
          { upsert: true, new: true }
        );
        createdRooms.push(savedRoom);
      }
      if (createdRooms.length > 0) {
        newProperty.totalRooms = Math.max(newProperty.totalRooms || 0, createdRooms.length);
        await newProperty.save();
      }
    }

    try {
      await AuditLog.create({
        action: "PROPERTY_CREATED",
        performedBy: req.user?.email || "Admin",
        targetType: "Property",
        targetId: newProperty.propertyId,
        details: { name: newProperty.name, basePrice: newProperty.basePrice, pricePerNight: newProperty.pricePerNight }
      });
    } catch {}

    const rooms = await Room.find({ propertyId: newProperty.propertyId }).sort({ roomNumber: 1 });
    const resultData = newProperty.toObject();
    resultData.rooms = rooms;

    return res.status(201).json({
      success: true,
      message: `Property "${newProperty.name}" created successfully.`,
      data: resultData
    });
  } catch (err) {
    console.error("Create property error:", err);
    if (err && err.code === 11000) {
      const dupField = err.keyPattern ? Object.keys(err.keyPattern)[0] : "slug";
      const dupVal = err.keyValue ? err.keyValue[dupField] : "";
      return res.status(409).json({
        success: false,
        code: dupField === "slug" ? "DUPLICATE_SLUG" : "DUPLICATE_KEY",
        message: dupField === "slug"
          ? `A property with slug "${dupVal}" already exists.`
          : `A property with this ${dupField} already exists.`
      });
    }
    return res.status(500).json({ success: false, message: err.message || "Failed to create property" });
  }
});

// PUT /api/properties/:id - Update existing property
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body;

    const property = await Property.findOne({
      $or: [{ propertyId: id }, ...(id.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: id }] : []), { slug: id }]
    });

    if (!property) {
      return res.status(404).json({ success: false, message: `Property not found with ID: ${id}` });
    }

    // Check explicit slug update before modifying property (exclude own _id)
    if (body.slug !== undefined && body.slug !== null && String(body.slug).trim() !== "") {
      const normalizedSlug = Property.toSlug(body.slug);
      if (!normalizedSlug) {
        return res.status(400).json({
          success: false,
          message: "Provided slug is invalid. Use alphanumeric characters and hyphens."
        });
      }
      const conflictingProp = await Property.findOne({
        slug: normalizedSlug,
        _id: { $ne: property._id }
      }).select("_id propertyId slug").lean();
      if (conflictingProp) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_SLUG",
          message: `Another property already uses the slug "${normalizedSlug}".`
        });
      }
      property.slug = normalizedSlug;
    }

    // Update fields
    Object.keys(body).forEach((key) => {
      if (key !== "_id" && key !== "propertyId" && key !== "slug") {
        property[key] = body[key];
      }
    });

    if (!property.slug) {
      property.slug = await Property.generateUniqueSlug(property.name || property.propertyId, property._id);
    }

    if (!property.image && property.gallery && property.gallery.length > 0) {
      property.image = property.gallery[0];
    }
    if (body.image) {
      property.image = body.image;
    }

    if (body.basePrice !== undefined) {
      property.basePrice = Number(body.basePrice);
      if (body.pricePerNight === undefined) property.pricePerNight = property.basePrice;
    }
    if (body.pricePerNight !== undefined) {
      property.pricePerNight = Number(body.pricePerNight);
      if (body.basePrice === undefined) property.basePrice = property.pricePerNight;
    }
    if (body.includedGuests !== undefined) property.includedGuests = Number(body.includedGuests);
    if (body.maxOccupancy !== undefined) property.maxOccupancy = Number(body.maxOccupancy);
    if (body.maxAdults !== undefined) property.maxAdults = Number(body.maxAdults);
    if (body.maxChildren !== undefined) property.maxChildren = Number(body.maxChildren);
    if (body.additionalAdultPrice !== undefined) property.additionalAdultPrice = Number(body.additionalAdultPrice);
    if (body.additionalChildPrice !== undefined) property.additionalChildPrice = Number(body.additionalChildPrice);
    if (body.extraBedPrice !== undefined) property.extraBedPrice = Number(body.extraBedPrice);
    if (body.extraBedAllowed !== undefined) property.extraBedAllowed = Boolean(body.extraBedAllowed);
    if (body.weekendPrice !== undefined) property.weekendPrice = Number(body.weekendPrice);
    if (body.seasonalPrice !== undefined) property.seasonalPrice = Number(body.seasonalPrice);
    if (body.gstType !== undefined) property.gstType = body.gstType;
    if (body.gstAmount !== undefined) property.gstAmount = Number(body.gstAmount || 0);
    if (body.gstPercentage !== undefined) {
      property.gstPercentage = body.gstPercentage === "" || body.gstPercentage === null ? null : Number(body.gstPercentage);
    }
    if (body.status !== undefined) {
      property.status = body.status;
      property.isPublished = body.status === "published";
    }

    const normalizedRoomTypes = resolveIncomingRoomTypes(body, property.basePrice || property.pricePerNight || 2500);
    if (normalizedRoomTypes !== undefined) {
      property.roomTypes = normalizedRoomTypes;
    }

    if (body.city && String(body.city).trim()) {
      const cityName = String(body.city).trim();
      property.city = cityName;
      const citySlug = cityName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      try {
        await City.findOneAndUpdate(
          { name: new RegExp(`^${cityName}$`, "i") },
          { $setOnInsert: { name: cityName, slug: citySlug, state: "Karnataka", active: true } },
          { upsert: true }
        );
      } catch {}
    }

    // Sync rooms if provided
    if (body.rooms && Array.isArray(body.rooms) && body.rooms.length > 0) {
      for (const rm of body.rooms) {
        const roomNum = String(rm.roomNumber || rm.number || "").trim();
        if (!roomNum) continue;
        const roomId = rm.roomId || `RM-${property.propertyId}-${roomNum}`;
        await Room.findOneAndUpdate(
          { roomId },
          {
            roomId,
            roomNumber: roomNum,
            propertyId: property.propertyId,
            propertyName: property.name,
            type: rm.type || rm.roomType || property.roomType || "Luxury Suite",
            price: Number(rm.price || property.basePrice || property.pricePerNight),
            capacity: Number(rm.capacity || property.maxOccupancy || 2),
            floor: rm.floor || "Ground",
            status: rm.status || "Available",
            amenities: rm.amenities || property.amenities || []
          },
          { upsert: true, new: true }
        );
      }
      property.totalRooms = Math.max(property.totalRooms || 0, body.rooms.length);
    }

    await property.save();

    try {
      await AuditLog.create({
        action: "PROPERTY_UPDATED",
        performedBy: req.user?.email || "Admin",
        targetType: "Property",
        targetId: property.propertyId,
        details: { name: property.name }
      });
    } catch {}

    const rooms = await Room.find({ propertyId: property.propertyId }).sort({ roomNumber: 1 });
    const resultData = property.toObject();
    resultData.rooms = rooms;

    return res.status(200).json({
      success: true,
      message: `Property "${property.name}" updated successfully.`,
      data: resultData
    });
  } catch (err) {
    console.error("Update property error:", err);
    if (err && err.code === 11000) {
      const dupField = err.keyPattern ? Object.keys(err.keyPattern)[0] : "slug";
      const dupVal = err.keyValue ? err.keyValue[dupField] : "";
      return res.status(409).json({
        success: false,
        code: dupField === "slug" ? "DUPLICATE_SLUG" : "DUPLICATE_KEY",
        message: dupField === "slug"
          ? `Another property already uses the slug "${dupVal}".`
          : `Duplicate ${dupField} value already exists.`
      });
    }
    return res.status(500).json({ success: false, message: err.message || "Failed to update property" });
  }
});

// PATCH /api/properties/:id/status - Update property publish/active status
router.patch("/:id/status", async (req, res) => {
  try {
    const { id } = req.params;
    const { active, status } = req.body;

    const property = await Property.findOne({
      $or: [{ propertyId: id }, ...(id.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: id }] : []), { slug: id }]
    });

    if (!property) return res.status(404).json({ success: false, message: "Property not found" });

    if (active !== undefined) property.active = Boolean(active);
    if (status) {
      property.status = status;
      property.isPublished = status === "published";
    }

    await property.save();

    return res.status(200).json({
      success: true,
      message: `Property status updated`,
      data: property
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to update property status" });
  }
});

// DELETE /api/properties/:id - Soft-delete / Archive property
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const property = await Property.findOne({
      $or: [{ propertyId: id }, ...(id.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: id }] : []), { slug: id }]
    });

    if (!property) {
      return res.status(404).json({ success: false, message: `Property not found with ID: ${id}` });
    }

    // Soft delete / archive to protect booking and financial audit records
    property.isDeleted = true;
    property.deletedAt = new Date();
    property.active = false;
    property.status = "archived";
    property.isPublished = false;
    await property.save();

    try {
      await AuditLog.create({
        action: "PROPERTY_DELETED",
        performedBy: req.user?.email || "Admin",
        targetType: "Property",
        targetId: property.propertyId,
        details: { name: property.name, action: "Soft-deleted and removed from public view" }
      });
    } catch {}

    return res.status(200).json({
      success: true,
      message: `Property "${property.name}" deleted and safely archived.`
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to delete property" });
  }
});

module.exports = router;
