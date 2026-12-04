export type BeatId = string;

export type ImageCrop = {
  x: number;
  y: number;
  w: number;
  h: number;
  unit: "ratio";
};

/** Core beat metadata. */
export interface BeatCore {
  id: BeatId;
  name: string;
  bpm: string;
  key: string;
  tags: string[];
  rating: number;
  color: string;
  color2: string;
  needs_resolution: boolean;
  artwork_data_url: string | null;
  artwork_preview_data_url?: string | null;
  artwork_crop?: ImageCrop | null;
}

/** Opaque Galer Cloud reference. Provider-specific identifiers stay behind adapters. */
export interface GalerCloudObjectRef {
  object_id: string;
  revision?: string | null;
  filename?: string | null;
  mime_type?: string | null;
  size_bytes?: number | null;
}

export interface BeatAssets {
  master: GalerCloudObjectRef | null;
  wav: GalerCloudObjectRef | null;
  artwork: GalerCloudObjectRef | null;
  project: GalerCloudObjectRef | null;
  samples: GalerCloudObjectRef | null;
  stems: GalerCloudObjectRef | null;
  loop: GalerCloudObjectRef | null;
}

/** Canonical record targeted by the Web migration. */
export interface BeatRecord extends BeatCore {
  assets: BeatAssets;
  offline_available?: boolean;
  sync_status?: string | null;
}
