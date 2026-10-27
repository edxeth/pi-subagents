// Use with `node --import <this file> --test <suite>`; see hooks.mjs.
import { register } from "node:module";

register("./hooks.mjs", import.meta.url);
