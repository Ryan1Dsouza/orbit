import { createRoot } from "react-dom/client";
import "./src/styles.css";
import "./src/landing.css";
import { App } from "./src/App";

createRoot(document.getElementById("root")!).render(<App />);
