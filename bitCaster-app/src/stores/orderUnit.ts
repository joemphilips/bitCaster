import { create } from "zustand";
import { persist } from "zustand/middleware";

/** The unit in which a person types a purchase in a prediction market. */
type OrderUnit = "sats" | "shares";

interface OrderUnitState {
  unit: OrderUnit;
  setUnit: (unit: OrderUnit) => void;
}

/** A choice of this browser. A purchase states sats until the person chooses shares. */
export const useOrderUnitStore = create<OrderUnitState>()(
  persist((set) => ({ unit: "sats", setUnit: (unit) => set({ unit }) }), {
    name: "bitcaster-order-unit",
    // Any stored value other than a chosen "shares" means sats.
    merge: (stored, current) => ({
      ...current,
      unit: (stored as { unit?: unknown } | null)?.unit === "shares" ? "shares" : "sats",
    }),
  }),
);
