// Recharts, loaded only when a page with a chart opens (v1.40.1): App.js draws each chart with the
// components passed to its draw function, so none of this is in the code a launch has to load.
import * as Recharts from "recharts";

export default function Chart({ draw }) {
  return draw(Recharts);
}
