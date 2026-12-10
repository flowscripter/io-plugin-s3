import { PLUGGABLE_IO_FRAMEWORK_PROVIDER_FACTORY_EXTENSION_POINT } from "@flowscripter/pluggable-io-framework-api";
import type { Plugin } from "@flowscripter/dynamic-plugin-framework/plugin";
import { s3IOProviderFactory } from "./S3IOProviderFactory.ts";
import packageJson from "../package.json" with { type: "json" };

const API_PACKAGE = "@flowscripter/pluggable-io-framework-api";

/**
 * Registers the `s3` provider factory. The API package is supplied by the host, so the
 * plugin declares the version range it supports, read from its `package.json` peer dependency.
 */
const s3Plugin: Plugin = {
  extensionDescriptors: [
    {
      extensionPoint: PLUGGABLE_IO_FRAMEWORK_PROVIDER_FACTORY_EXTENSION_POINT,
      factory: { create: () => Promise.resolve(s3IOProviderFactory) },
    },
  ],
  sharedModules: { [API_PACKAGE]: packageJson.peerDependencies[API_PACKAGE] },
};

export default s3Plugin;
