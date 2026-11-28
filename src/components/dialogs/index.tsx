import { lazy, Suspense } from "react";
import { DrainDialog } from "../DrainDialog";
import { DrainBatchDialog } from "../DrainBatchDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { ScaleDialog } from "./ScaleDialog";
import { PortForwardDialog } from "./PortForwardDialog";
import { WorkspaceDialog } from "./WorkspaceDialog";
import { WhatsNewDialog } from "./WhatsNewDialog";
import { SettingsDialog } from "./settings/SettingsDialog";

const CreateDialog = lazy(() => import("../CreateDialog").then((m) => ({ default: m.CreateDialog })));

export function Dialogs() {
  return (
    <>
      <ConfirmDialog />
      <DrainBatchDialog />
      <DrainDialog />
      <ScaleDialog />
      <PortForwardDialog />
      <Suspense fallback={null}>
        <CreateDialog />
      </Suspense>
      <SettingsDialog />
      <WorkspaceDialog />
      <WhatsNewDialog />
    </>
  );
}
