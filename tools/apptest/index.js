import React from "react";
import { createRoot } from "react-dom/client";
import App, * as parts from "./App";
// Glyn signed in, on a phone with two-step done. A test can seed the database first (window.__seed).
const OWNER = "00000000-0000-4000-8000-000000000001";
window.__session = { user: { id: OWNER, email: "owner@example.com" }, expires_at: Math.floor(Date.now() / 1000) + 3600, access_token: "x" };
window.__db = window.__seed ? JSON.parse(JSON.stringify(window.__seed)) : { profiles: [{ id: OWNER, role: "owner" }] };
window.__fns = parts;
createRoot(document.getElementById("root")).render(<App />);
