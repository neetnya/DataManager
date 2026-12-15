import { html, render } from "./lib/html.js";
import App from "./App.js";

const root = document.getElementById("root");
if (root) {
  render(html`<${App} />`, root);
}
