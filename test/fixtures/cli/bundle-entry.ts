// A stand-in process entry for the bundle tests. Like every real entry, it pulls in the frozen contracts.
import { CONTRACTS_VERSION, glassName } from "../../../src/shared/contracts.ts";

console.log(CONTRACTS_VERSION, glassName("demo", "950001"), new URL("./public/", import.meta.url).pathname);
