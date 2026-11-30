import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../../apps/single-workspace/dist/project-resource-profiles.js";

export const daemonProjectProfiles = () =>
  makeProjectResourceProfilePort(projectResourceProfilesFromEnvironment());
