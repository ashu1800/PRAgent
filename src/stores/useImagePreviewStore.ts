import { create } from "zustand";
import type { PreviewImageItem } from "@/components/ui/ImagePreviewModal";

export interface ImagePreviewGalleryState {
  items: PreviewImageItem[];
  index: number;
}

interface ImagePreviewStore {
  gallery: ImagePreviewGalleryState | null;
  openGallery: (items: PreviewImageItem[], index?: number) => void;
  setIndex: (index: number) => void;
  close: () => void;
}

export const useImagePreviewStore = create<ImagePreviewStore>((set) => ({
  gallery: null,
  openGallery: (items, index = 0) => {
    if (items.length === 0) return;
    set({
      gallery: {
        items,
        index: Math.max(0, Math.min(items.length - 1, index)),
      },
    });
  },
  setIndex: (index) =>
    set((state) =>
      state.gallery ? { gallery: { ...state.gallery, index } } : state
    ),
  close: () => set({ gallery: null }),
}));
