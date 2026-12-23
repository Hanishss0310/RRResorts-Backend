/**
 * RR Resorts and Villas - Authoritative Server-Side Pricing Engine
 * Computes exact room, weekend, seasonal, meal, tax, coupon amounts, and cash booking surcharge
 * Uses integer paise / exact rounding to avoid floating-point errors
 */

const Property = require("../Models/Property");
const Coupon = require("../Models/Coupon");
const Offer = require("../Models/Offer");

/**
 * Format date to YYYY-MM-DD
 */
function toDateStr(d) {
  if (typeof d === "string") return d.split("T")[0];
  return d.toISOString().split("T")[0];
}

function parseUtcDate(dateInput) {
  const str = toDateStr(dateInput);
  const parts = str.split("-").map(Number);
  if (parts.length === 3 && parts.every((n) => !isNaN(n))) {
    return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  }
  const parsed = new Date(dateInput);
  return parsed;
}

/**
 * Calculate dates between checkIn and checkOut (UTC calendar-safe)
 */
function getDatesInRange(startDateStr, endDateStr) {
  const dates = [];
  const start = parseUtcDate(startDateStr);
  const end = parseUtcDate(endDateStr);

  // Validate dates
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || start >= end) {
    throw new Error("Invalid check-in or check-out date range.");
  }

  const current = new Date(start.getTime());
  while (current < end) {
    dates.push(new Date(current.getTime()));
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Resolve roomTypes list from property.roomTypes or legacy seoMetadata.metaDescription
 */
function getPropertyRoomTypes(property) {
  if (Array.isArray(property.roomTypes) && property.roomTypes.length > 0) {
    return property.roomTypes;
  }
  if (property.seoMetadata?.metaDescription) {
    try {
      const parsed = JSON.parse(property.seoMetadata.metaDescription);
      if (parsed && Array.isArray(parsed.roomTypes)) return parsed.roomTypes;
    } catch {}
  }
  return [];
}

/**
 * Normalize rate plans within a roomType (supports Array & legacy Object format)
 */
function normalizeRoomPlans(plans, fallbackPrice = 2500) {
  if (Array.isArray(plans) && plans.length > 0) {
    return plans.map((p, idx) => ({
      id: p.id || `plan_${idx + 1}`,
      name: (p.name && String(p.name).trim()) || `Plan ${idx + 1}`,
      price: Number(p.price ?? fallbackPrice),
      weekendPrice: p.weekendPrice !== undefined && p.weekendPrice !== null && p.weekendPrice !== "" ? Number(p.weekendPrice) : 0
    }));
  }
  if (plans && typeof plans === "object") {
    return Object.entries(plans)
      .filter(([, val]) => val && typeof val === "object")
      .map(([key, val], idx) => ({
        id: val.id || key || `plan_${idx + 1}`,
        name: (val.name && String(val.name).trim()) || (key === "withBreakfast" ? "Room with Breakfast" : key === "roomOnly" ? "Room Only" : key),
        price: Number(val.price ?? fallbackPrice),
        weekendPrice: val.weekendPrice !== undefined && val.weekendPrice !== null && val.weekendPrice !== "" ? Number(val.weekendPrice) : 0
      }));
  }
  return [];
}

/**
 * Resolve nightly weekend rate consistently across property & room plans
 */
function resolveWeekendNightlyRate({ property, matchedPlan, basePricePerNight }) {
  const planWeekend = matchedPlan ? Number(matchedPlan.weekendPrice || 0) : 0;
  if (planWeekend > 0) {
    return planWeekend;
  }

  const propertyWeekend = Number(property.weekendPrice || 0);
  if (propertyWeekend > 0) {
    const propertyBase = Number(property.basePrice || property.pricePerNight || basePricePerNight);
    if (!matchedPlan || basePricePerNight === propertyBase || propertyBase <= 0) {
      return propertyWeekend;
    }
    return Math.round(basePricePerNight * (propertyWeekend / propertyBase));
  }

  const weekendMultiplier = Number(property.weekendMultiplier);
  if (!isNaN(weekendMultiplier) && weekendMultiplier > 1) {
    return Math.round(basePricePerNight * weekendMultiplier);
  }

  return basePricePerNight;
}

/**
 * Calculate price breakdown for a stay
 */
async function calculateStayPrice({
  propertyId,
  roomTypeId = null,
  roomType = null,
  planId = null,
  ratePlan = null,
  checkIn,
  checkOut,
  roomsCount = 1,
  adults = 2,
  children = 0,
  extraBeds = 0,
  selectedMeals = {},
  couponCode = null,
  isCashPayment = false
}) {
  // 1. Fetch Property
  let property = null;
  if (propertyId) {
    if (String(propertyId).match(/^[0-9a-fA-F]{24}$/)) {
      property = await Property.findById(propertyId);
    }
    if (!property) {
      property = await Property.findOne({
        $or: [{ propertyId }, { slug: propertyId }]
      });
    }
  }

  if (!property) {
    throw new Error(`Property not found with ID/Slug: ${propertyId}`);
  }

  const rooms = Math.max(1, parseInt(roomsCount, 10) || 1);
  const numAdults = Math.max(1, parseInt(adults, 10) || 1);
  const numChildren = Math.max(0, parseInt(children, 10) || 0);
  const numExtraBeds = Math.max(0, parseInt(extraBeds, 10) || 0);

  // Resolve specific Room Type and Rate Plan if specified
  const roomTypesList = getPropertyRoomTypes(property);
  let matchedRoomType = null;
  if (roomTypesList.length > 0) {
    if (roomTypeId) {
      matchedRoomType = roomTypesList.find((rt) => rt.id === roomTypeId);
    }
    if (!matchedRoomType && roomType) {
      const rtLower = String(roomType).toLowerCase();
      matchedRoomType = roomTypesList.find(
        (rt) => rt.name && (rt.name.toLowerCase() === rtLower || rtLower.startsWith(rt.name.toLowerCase()))
      );
    }
  }

  let matchedPlan = null;
  if (matchedRoomType) {
    const plansList = normalizeRoomPlans(matchedRoomType.plans, property.basePrice || property.pricePerNight || 2500);
    if (planId) {
      matchedPlan = plansList.find((p) => p.id === planId);
    }
    if (!matchedPlan && ratePlan) {
      const rpLower = String(ratePlan).toLowerCase().trim();
      matchedPlan = plansList.find((p) => p.name.toLowerCase().trim() === rpLower);
    }
  }

  // People-Based Room Capacity Configuration (Room Type overrides Property defaults when present)
  const maxOccupancyPerRoom =
    Number(matchedRoomType?.maxGuests) ||
    property.maxOccupancy ||
    (property.maxAdults ? property.maxAdults + (property.maxChildren || 2) : 5);
  const maxAdultsPerRoom = Number(matchedRoomType?.maxAdults) || property.maxAdults || 4;
  const maxChildrenPerRoom = Number(matchedRoomType?.maxChildren ?? property.maxChildren ?? 3);
  const includedGuestsPerRoom = property.includedGuests || 2;

  const totalMaxOccupancy = maxOccupancyPerRoom * rooms;
  const totalMaxAdults = maxAdultsPerRoom * rooms;
  const totalGuests = numAdults + numChildren;

  // Validate Capacity
  if (totalGuests > totalMaxOccupancy) {
    throw new Error(
      `Guest capacity exceeded: ${totalGuests} guests selected, but ${rooms} room(s) can accommodate at most ${totalMaxOccupancy} guests.`
    );
  }

  if (numAdults > totalMaxAdults) {
    throw new Error(
      `Adult capacity exceeded: ${numAdults} adults selected, but ${rooms} room(s) can accommodate at most ${totalMaxAdults} adults.`
    );
  }

  // Pricing Parameters (Selected Plan tariff overrides Property basePrice when matched)
  const basePricePerNight = matchedPlan ? Number(matchedPlan.price) : (property.basePrice || property.pricePerNight || 2500);
  const additionalAdultPrice = property.additionalAdultPrice !== undefined ? property.additionalAdultPrice : 500;
  const additionalChildPrice = property.additionalChildPrice !== undefined ? property.additionalChildPrice : 300;
  const extraBedPrice = property.extraBedPrice !== undefined ? property.extraBedPrice : 400;
  const seasonalRates = property.seasonalRates || [];

  // 2. Generate each night in stay and compute nightly rate
  const stayDates = getDatesInRange(checkIn, checkOut);
  const nightsCount = stayDates.length;

  let totalBaseRoomCostPaise = 0;
  let weekdayNights = 0;
  let weekendNights = 0;
  const nightBreakdown = [];

  for (const dateObj of stayDates) {
    const dateStr = toDateStr(dateObj);
    const dayOfWeek = dateObj.getUTCDay(); // 0 = Sun, 5 = Fri, 6 = Sat
    const isWeekend = dayOfWeek === 5 || dayOfWeek === 6;

    let nightRate = basePricePerNight;
    let rateType = "standard";

    // Seasonal check: only applies if date falls in a configured season range
    const matchedSeason = seasonalRates.find((s) => {
      return dateStr >= s.startDate && dateStr <= s.endDate;
    });

    if (matchedSeason && matchedSeason.pricePerNight) {
      nightRate = matchedSeason.pricePerNight;
      rateType = `seasonal (${matchedSeason.name || "Special Season"})`;
      weekdayNights += 1;
    } else if (isWeekend) {
      const resolvedWeekend = resolveWeekendNightlyRate({
        property,
        matchedPlan,
        basePricePerNight
      });
      nightRate = resolvedWeekend;
      rateType = resolvedWeekend !== basePricePerNight ? "weekend" : "standard";
      weekendNights += 1;
    } else {
      weekdayNights += 1;
    }

    const roomRateForNight = nightRate * rooms;
    totalBaseRoomCostPaise += roomRateForNight * 100;

    nightBreakdown.push({
      date: dateStr,
      ratePerRoom: nightRate,
      rateType,
      rooms,
      totalForNight: roomRateForNight
    });
  }

  const totalBaseRoomCost = Math.round(totalBaseRoomCostPaise / 100);

  // 3. People-Based Extra Guest Calculation
  const totalIncludedGuests = includedGuestsPerRoom * rooms;
  const includedAdults = Math.min(numAdults, totalIncludedGuests);
  const remainingSlots = Math.max(0, totalIncludedGuests - includedAdults);
  const includedChildren = Math.min(numChildren, remainingSlots);

  const extraAdults = Math.max(0, numAdults - includedAdults);
  const extraChildren = Math.max(0, numChildren - includedChildren);

  const extraAdultCharges = extraAdults * additionalAdultPrice * nightsCount;
  const extraChildCharges = extraChildren * additionalChildPrice * nightsCount;
  const extraBedCharges = numExtraBeds * extraBedPrice * nightsCount;
  const totalExtraGuestCharges = extraAdultCharges + extraChildCharges + extraBedCharges;

  // 4. Calculate Meal Packages
  let mealTotalPaise = 0;
  const mealsBreakdown = [];
  const availableMeals = property.meals || [];

  if (selectedMeals && typeof selectedMeals === "object") {
    for (const [mealId, qty] of Object.entries(selectedMeals)) {
      const quantity = parseInt(qty, 10) || 0;
      if (quantity > 0) {
        const mealDef = availableMeals.find((m) => m.id === mealId);
        const unitPrice = mealDef ? mealDef.price : 0;
        const mealCost = unitPrice * quantity;
        mealTotalPaise += mealCost * 100;
        mealsBreakdown.push({
          mealId,
          name: mealDef ? mealDef.name : mealId,
          unitPrice,
          quantity,
          total: mealCost
        });
      }
    }
  }

  const mealTotal = Math.round(mealTotalPaise / 100);
  const subTotalBeforeDiscount = totalBaseRoomCost + totalExtraGuestCharges + mealTotal;

  // 5. Coupon / Promotion Code Validation
  let discountAmount = 0;
  let appliedCoupon = null;

  if (couponCode && String(couponCode).trim().length > 0) {
    const cleanCoupon = String(couponCode).toUpperCase().trim();
    const propId = property?.propertyId || propertyId;
    const now = new Date();

    const coupon = await Coupon.findOne({ code: cleanCoupon, active: true });

    if (coupon) {
      const validation = coupon.validateForBooking(subTotalBeforeDiscount, propId);
      if (validation.valid) {
        discountAmount = validation.discountAmount;
        appliedCoupon = {
          code: coupon.code,
          title: coupon.title,
          discountAmount
        };
      }
    } else {
      const offer = await Offer.findOne({ code: cleanCoupon, isActive: true });
      if (offer) {
        let isEligible = true;
        if (offer.validFrom && now < new Date(offer.validFrom)) isEligible = false;
        if (offer.validTo && now > new Date(offer.validTo)) isEligible = false;
        if (offer.usageLimit && offer.usageCount >= offer.usageLimit) isEligible = false;
        if (offer.minBookingAmount && subTotalBeforeDiscount < offer.minBookingAmount) isEligible = false;
        if (offer.applicableProperties && offer.applicableProperties.length > 0 && propId) {
          if (!offer.applicableProperties.includes(propId)) isEligible = false;
        }

        if (isEligible) {
          if (offer.discountType === "percentage") {
            discountAmount = Math.round((subTotalBeforeDiscount * offer.discountValue) / 100);
            const maxD = offer.maxDiscount || 10000;
            if (maxD && discountAmount > maxD) discountAmount = maxD;
          } else {
            discountAmount = Math.min(subTotalBeforeDiscount, offer.discountValue);
          }
          appliedCoupon = {
            code: offer.code,
            title: offer.title,
            discountAmount
          };
        }
      }
    }
  }

  const taxableAmount = Math.max(0, subTotalBeforeDiscount - discountAmount);

  // 6. GST Taxes (Room-type tax overrides property tax when a room category is matched)
  let taxRate = 0.12;
  let taxes = 0;

  const effectiveGstType = matchedRoomType?.gstType || property.gstType;
  const effectiveGstAmount = matchedRoomType ? matchedRoomType.gstAmount : property.gstAmount;
  const effectiveGstPercentage = matchedRoomType ? matchedRoomType.gstPercentage : property.gstPercentage;

  if (effectiveGstType === "exempt") {
    taxRate = 0;
    taxes = 0;
  } else if (effectiveGstType === "fixed" && effectiveGstAmount !== undefined && effectiveGstAmount !== null && Number(effectiveGstAmount) >= 0) {
    taxes = Math.round(Number(effectiveGstAmount) * nightsCount * rooms);
    taxRate = taxableAmount > 0 ? (taxes / taxableAmount) : 0;
  } else if (effectiveGstType === "percentage" && effectiveGstPercentage !== undefined && effectiveGstPercentage !== null && !isNaN(effectiveGstPercentage)) {
    taxRate = Number(effectiveGstPercentage) / 100;
    taxes = Math.round(taxableAmount * taxRate);
  } else if (effectiveGstAmount !== undefined && effectiveGstAmount !== null && Number(effectiveGstAmount) > 0 && !matchedRoomType) {
    taxes = Math.round(Number(effectiveGstAmount));
    taxRate = taxableAmount > 0 ? (taxes / taxableAmount) : 0;
  } else if (effectiveGstAmount !== undefined && effectiveGstAmount !== null && Number(effectiveGstAmount) > 0 && matchedRoomType) {
    // Room-type standard per-night fixed or calculated fallback matches frontend per-night room GST
    const avgNightlyRate = (totalBaseRoomCost + totalExtraGuestCharges) / (nightsCount * rooms);
    taxRate = avgNightlyRate >= 7500 ? 0.18 : 0.12;
    taxes = Math.round(taxableAmount * taxRate);
  } else if (effectiveGstPercentage !== undefined && effectiveGstPercentage !== null && !isNaN(effectiveGstPercentage)) {
    taxRate = Number(effectiveGstPercentage) / 100;
    taxes = Math.round(taxableAmount * taxRate);
  } else {
    // Standard Slab (Under ₹7,500/night avg => 12%, ₹7,500+ => 18%)
    const avgNightlyRate = (totalBaseRoomCost + totalExtraGuestCharges) / (nightsCount * rooms);
    taxRate = avgNightlyRate >= 7500 ? 0.18 : 0.12;
    taxes = Math.round(taxableAmount * taxRate);
  }

  // 7. Online Standard Total
  const onlineTotal = taxableAmount + taxes;

  // 8. Cash Surcharge Rule:
  // Formula: Cash Surcharge = ₹150 + (Room Base Price × 2%)
  // Cash Booking Total = Online Booking Total + Cash Surcharge
  // Surcharge must always be greater than ₹150.
  const baseForSurcharge = totalBaseRoomCost + totalExtraGuestCharges;
  const cashSurcharge = Math.round(150 + (baseForSurcharge * 0.02));
  const cashTotal = onlineTotal + cashSurcharge;

  const totalPayable = isCashPayment ? cashTotal : onlineTotal;

  return {
    propertyId: property.propertyId,
    propertyName: property.name,
    roomTypeId: matchedRoomType?.id || roomTypeId || "",
    roomTypeName: matchedRoomType?.name || roomType || "",
    planId: matchedPlan?.id || planId || "",
    ratePlanName: matchedPlan?.name || ratePlan || "",
    checkIn: toDateStr(stayDates[0]),
    checkOut: toDateStr(new Date(stayDates[stayDates.length - 1].getTime() + 86400000)),
    nights: nightsCount,
    rooms,
    adults: numAdults,
    children: numChildren,
    extraBeds: numExtraBeds,
    capacity: {
      maxOccupancyPerRoom,
      maxAdultsPerRoom,
      maxChildrenPerRoom,
      includedGuestsPerRoom,
      totalMaxOccupancy,
      totalMaxAdults,
      totalGuests
    },
    pricing: {
      basePricePerNight,
      effectiveNightlyAvg: nightsCount > 0 ? Math.round(totalBaseRoomCost / (nightsCount * rooms)) : basePricePerNight,
      weekdayNights,
      weekendNights,
      weekendApplied: nightBreakdown.some((n) => n.rateType === "weekend"),
      totalBaseRoomCost,
      totalRoomCost: totalBaseRoomCost + totalExtraGuestCharges,
      nightBreakdown,
      // People-based breakdown
      includedGuests: totalIncludedGuests,
      includedAdults,
      includedChildren,
      extraAdults,
      extraChildren,
      extraAdultPrice: additionalAdultPrice,
      extraChildPrice: additionalChildPrice,
      extraBedPrice,
      extraAdultCharges,
      extraChildCharges,
      extraBedCharges,
      totalExtraGuestCharges,
      // Combined breakdown
      mealTotal,
      mealsBreakdown,
      subTotal: subTotalBeforeDiscount,
      discountAmount,
      appliedCoupon,
      taxableAmount,
      taxRate: Math.round(taxRate * 100),
      taxes,
      onlineTotal,
      cashSurcharge,
      cashTotal,
      isCashPayment: Boolean(isCashPayment),
      totalPayable,
      currency: "INR"
    }
  };
}

module.exports = {
  calculateStayPrice,
  getDatesInRange
};
