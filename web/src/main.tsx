import { render } from "preact";
import { App } from "./App";
import { setLang, lang } from "./i18n";
import "./prefs";
import { start } from "./store";
import "./styles/app.css";

setLang(lang.value);
start();
render(<App />, document.getElementById("app")!);
