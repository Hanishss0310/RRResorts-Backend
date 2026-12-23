const mongoose = require("mongoose");

const propertyOptionSchema = new mongoose.Schema(
  {
    kind: {
      type: String,
      enum: ["category", "type"],
      required: true,
      index: true
    },
    value: {
      type: String,
      required: true,
      trim: true
    },
    label: {
      type: String,
      required: true,
      trim: true
    },
    isDefault: {
      type: Boolean,
      default: false
    },
    active: {
      type: Boolean,
      default: true
    }
  },
  {
    timestamps: true
  }
);

propertyOptionSchema.index({ kind: 1, value: 1 }, { unique: true });

module.exports = mongoose.model("PropertyOption", propertyOptionSchema);
