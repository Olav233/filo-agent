import { providerBrand } from "./providerBrand.js";

// Provider logos (src/assets/providers, see SOURCE.txt). Inlined so the one-colour marks
// follow the theme through currentColor.
const files = import.meta.glob("../assets/providers/*.svg", { query: "?raw", import: "default", eager: true });
const svg = name => files[`../assets/providers/${name}.svg`];

export function providerLogo(provider, custom = false) {
  const brand = providerBrand(provider, custom);
  return brand ? svg(brand) : null;
}
