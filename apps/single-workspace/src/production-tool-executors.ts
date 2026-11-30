import {
  BUILTIN_EXECUTORS,
  makeFetchExecutor,
  type ToolExecutor,
} from "@arbor/tool-runtime";
import { downloadPublicHttp } from "./transport/public-http-client.js";

export const productionToolExecutors: ReadonlyArray<ToolExecutor> =
  BUILTIN_EXECUTORS.map((executor) =>
    executor.name === "fetch"
      ? makeFetchExecutor({ download: downloadPublicHttp })
      : executor,
  );
