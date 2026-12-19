import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import toast from "react-hot-toast";
import { Image as ImageIcon, Plus, Trash2, X, ExternalLink } from "lucide-react";
import { api } from "../utils/api.js";

function RoomAssetsPanel({ isOpen, onClose, roomId, socket }) {
  const [assets, setAssets] = useState([]);
  const [loading, setLoading] = useState(false);
  const [title, setTitle] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen || !roomId) return undefined;
    let mounted = true;
    setLoading(true);
    api
      .getRoomAssets(roomId)
      .then((res) => {
        if (mounted && res?.success) {
          setAssets(res.assets || []);
        }
      })
      .catch((err) => {
        toast.error(err.message || "Unable to load room assets");
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [isOpen, roomId]);

  useEffect(() => {
    if (!socket || !roomId) return undefined;

    const handleAdded = ({ roomId: eventRoomId, asset }) => {
      if (eventRoomId !== roomId || !asset) return;
      setAssets((prev) => {
        if (prev.some((a) => (a._id || a.id) === (asset._id || asset.id))) return prev;
        return [asset, ...prev];
      });
      toast.success(`New room asset: ${asset.title}`);
    };

    const handleDeleted = ({ roomId: eventRoomId, assetId }) => {
      if (eventRoomId !== roomId) return;
      setAssets((prev) => prev.filter((a) => (a._id || a.id) !== assetId));
    };

    socket.on("room-asset-added", handleAdded);
    socket.on("room-asset-deleted", handleDeleted);
    return () => {
      socket.off("room-asset-added", handleAdded);
      socket.off("room-asset-deleted", handleDeleted);
    };
  }, [socket, roomId]);

  const handleAddUrl = async (e) => {
    e.preventDefault();
    if (!imageUrl.trim()) {
      toast.error("Enter an image URL");
      return;
    }
    try {
      setIsSubmitting(true);
      const res = await api.createRoomAsset(roomId, {
        type: "url",
        title: title.trim() || "Shared Image",
        url: imageUrl.trim(),
      });
      if (res?.success && res.asset) {
        setAssets((prev) =>
          prev.some((a) => (a._id || a.id) === (res.asset._id || res.asset.id))
            ? prev
            : [res.asset, ...prev]
        );
        setTitle("");
        setImageUrl("");
        toast.success("Image added to room!");
      }
    } catch (err) {
      toast.error(err.message || "Failed to add image");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (assetId) => {
    try {
      await api.deleteRoomAsset(roomId, assetId);
      setAssets((prev) => prev.filter((a) => (a._id || a.id) !== assetId));
      toast.success("Asset removed");
    } catch (err) {
      toast.error(err.message || "Failed to remove asset");
    }
  };

  const resolveImageSrc = (asset) => {
    if (asset.type === "svg" && asset.svgContent) {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(asset.svgContent)}`;
    }
    return asset.url || "";
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 12 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-2xl border border-white/10 bg-slate-950/95 shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-white/10 px-5 py-3.5">
              <div className="flex items-center gap-2.5">
                <ImageIcon size={18} className="text-indigo-400" />
                <div>
                  <h3 className="text-sm font-bold text-white">Room Assets &amp; Images</h3>
                  <p className="text-[11px] text-slate-400">
                    Images, SVG diagrams, and AI assets delivered to #{roomId}
                  </p>
                </div>
              </div>
              <button
                onClick={onClose}
                className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 hover:bg-white/15 hover:text-white transition"
              >
                <X size={15} />
              </button>
            </div>

            <form
              onSubmit={handleAddUrl}
              className="flex flex-wrap gap-2 border-b border-white/10 bg-slate-900/50 px-5 py-3"
            >
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Title (optional)"
                className="w-40 rounded-lg border border-white/10 bg-black/50 px-3 py-1.5 text-xs text-white outline-none focus:border-[#007AFF]"
              />
              <input
                type="url"
                value={imageUrl}
                onChange={(e) => setImageUrl(e.target.value)}
                placeholder="https://example.com/diagram.png"
                className="flex-1 min-w-[180px] rounded-lg border border-white/10 bg-black/50 px-3 py-1.5 text-xs text-white outline-none focus:border-[#007AFF]"
              />
              <button
                type="submit"
                disabled={isSubmitting}
                className="flex items-center gap-1 rounded-lg bg-[#007AFF] hover:bg-[#0062CC] px-3 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50"
              >
                <Plus size={13} /> Add URL
              </button>
            </form>

            <div className="flex-1 overflow-y-auto p-5">
              {loading ? (
                <p className="text-center text-xs text-slate-400 py-8">Loading assets...</p>
              ) : assets.length === 0 ? (
                <p className="text-center text-xs text-slate-400 py-8">
                  No assets yet. Add an image URL above or ask Gemini to send an SVG/image via MCP.
                </p>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                  {assets.map((asset) => {
                    const id = asset._id || asset.id;
                    const src = resolveImageSrc(asset);
                    return (
                      <div
                        key={id}
                        className="rounded-xl border border-white/10 bg-black/40 overflow-hidden flex flex-col"
                      >
                        <div className="aspect-video bg-slate-900 flex items-center justify-center overflow-hidden p-2">
                          {src ? (
                            <img
                              src={src}
                              alt={asset.title}
                              className="max-h-full max-w-full object-contain rounded"
                            />
                          ) : (
                            <span className="text-[11px] text-slate-500">No preview</span>
                          )}
                        </div>
                        <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs border-t border-white/10">
                          <div className="min-w-0">
                            <p className="font-semibold text-white truncate">{asset.title}</p>
                            <p className="text-[10px] text-slate-400 truncate">
                              {asset.type.toUpperCase()} · {asset.uploadedByName}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {asset.type === "url" && asset.url && (
                              <a
                                href={asset.url}
                                target="_blank"
                                rel="noreferrer"
                                className="rounded-md border border-white/10 bg-white/5 p-1 text-slate-300 hover:text-white"
                                title="Open URL"
                              >
                                <ExternalLink size={12} />
                              </a>
                            )}
                            <button
                              onClick={() => handleDelete(id)}
                              className="rounded-md border border-rose-500/30 bg-rose-500/15 p-1 text-rose-300 hover:bg-rose-500/25"
                              title="Delete asset"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export default RoomAssetsPanel;
