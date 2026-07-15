import "./styles.css";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initToken } from "./api";

initToken();

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");
createRoot(container).render(<App />);
