// Constants the rent-a-mac page shows, without pulling the service into the page.
import { DEFAULT_HOUSE_FEE_RATE, feeLabel } from "../billing/house-fee";
export { MAC_PRICE_USD_PER_DAY, MAX_DAYS } from "./service";

/** The house fee as a label ("0.05%"), from the default rate. */
export const HOUSE_FEE_LABEL_FALLBACK = feeLabel(DEFAULT_HOUSE_FEE_RATE);
