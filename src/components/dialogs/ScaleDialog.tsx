import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { toast } from "../../store/app";
import { Btn, Field, inputCls, Modal } from "../../ui/prims";
import { useDialogs } from "../actions";

export function ScaleDialog() {
  const scale = useDialogs((s) => s.scale);
  const setScale = useDialogs((s) => s.setScale);
  const [value, setValue] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (scale) setValue(scale.current);
  }, [scale]);

  if (!scale) return null;
  return (
    <Modal
      open
      onClose={() => { if (!busy) setScale(undefined); }}
      title={`Scale ${scale.ref.name} · ${scale.ref.ctx}`}
      width={380}
      footer={
        <>
          <Btn disabled={busy} onClick={() => setScale(undefined)}>Отмена</Btn>
          <Btn
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.scale(scale.ref.ctx, scale.ref.gvp, scale.ref.name, scale.ref.ns!, value, scale.ref.uid);
                toast("ok", `Scale выполнен: ${scale.ref.name}`, `replicas: ${value}`);
                setScale(undefined);
              } catch (e: any) {
                toast("err", "Scale не выполнен", e.message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Scale
          </Btn>
        </>
      }
    >
      <Field label={`Replicas (сейчас: ${scale.current})`} htmlFor="scale-replicas">
        <div className="flex items-center gap-2">
          <Btn aria-label="Уменьшить число replicas" onClick={() => setValue((v) => Math.max(0, v - 1))}>−</Btn>
          <input
            id="scale-replicas"
            type="number"
            min={0}
            className={inputCls + " text-center w-20"}
            value={value}
            onChange={(e) => setValue(Math.max(0, parseInt(e.target.value || "0", 10)))}
          />
          <Btn aria-label="Увеличить число replicas" onClick={() => setValue((v) => v + 1)}>+</Btn>
        </div>
      </Field>
    </Modal>
  );
}
