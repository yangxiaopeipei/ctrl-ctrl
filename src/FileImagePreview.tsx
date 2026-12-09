import { useEffect, useState } from "react";
import { api } from "./api";

export default function FileImagePreview({ path, className }: { path: string; className: string }) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let request = 0;
    const refresh = () => {
      const current = ++request;
      void api.previewFile(path).then(
        (preview) => {
          if (request === current) setSrc(preview.image ?? null);
        },
        () => {
          if (request === current) setSrc(null);
        },
      );
    };

    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      request++;
      window.removeEventListener("focus", refresh);
    };
  }, [path]);

  if (!src) return null;
  return (
    <div className={className}>
      <img
        src={src}
        alt=""
        draggable={false}
        onError={() => setSrc((current) => (current === src ? null : current))}
      />
    </div>
  );
}
