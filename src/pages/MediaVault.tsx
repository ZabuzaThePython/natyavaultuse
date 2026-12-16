import { FolderPicker } from "@/components/folder-picker";
import { MediaRow, VideoCard, VideoDialog } from "@/components/media";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/convex/_generated/api";
import {
  cacheDriveUrl,
  connectDrive,
  driveKind,
  readDriveResult,
  stripDriveResult,
  uploadFileToDrive,
  type DriveBrowse,
  type DriveBrowseFile,
  type DriveBrowseFolder,
  type DriveSubtreeFile,
} from "@/lib/drive";
import { useAuth } from "@/hooks/use-auth";
import { useViewerIsStaff } from "@/lib/classes";
import {
  linkToMovFile,
  MAX_LINK_BYTES,
  playableVideoFile,
} from "@/lib/link-video";
import { explainRefusedRead } from "@/lib/media-error";
import { startMediaJob } from "@/lib/media-jobs";
import { useStudioName } from "@/lib/studios";
import { vaultItems, type VaultItem } from "@/lib/vault-shared";
import { youtubeIdFrom } from "@/lib/youtube";
import {
  addFolder,
  addMedia,
  childFolders,
  folderPath,
  folderSubtreeIds,
  importFromDrive,
  MAX_PERSISTENT_BYTES,
  mediaForFolderView,
  moveFolder,
  orderMedia,
  removeFolder,
  removeMedia,
  renameFolder,
  reorderMedia,
  storeFile,
  updateMedia,
  useVault,
  type DriveImportFile,
  type DriveImportFolder,
  type Folder,
  type MediaItem,
  type MediaKind,
} from "@/lib/vault";
import {
  ArrowLeft,
  ChevronRight,
  Folder as FolderIcon,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GripVertical,
  HardDrive,
  Info,
  Link as LinkIcon,
  Minimize2,
  Music2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Unplug,
  UploadCloud,
  Video,
} from "lucide-react";
import { useAction, useMutation, useQuery } from "convex/react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { toast } from "sonner";

/** Sentinel for the "no folder" option in the folder picker. */
const ROOT = "__root__";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Audio or video, decided from the uploaded file itself.
 *
 * Null for anything else: a photo or a document has no player in the vault, and
 * the old "anything unknown is audio" fallback is what filed three HEIC photos
 * as tracks that could never play.
 */
function detectKind(file: File): MediaKind | null {
  return driveKind(file.type, file.name);
}

/** Tacked onto an import message when photos or documents were passed over. */
function skippedPhrase(count: number): string {
  if (count === 0) return "";
  return ` ${count} photo${count === 1 ? "" : "s"} or document${
    count === 1 ? " was" : "s were"
  } skipped — the vault holds audio and video only.`;
}

interface UploadForm {
  title: string;
  /** Folder id, or ROOT for the vault root. */
  folderId: string;
  /**
   * A pasted link, used instead of a file when it is set: a YouTube address
   * plays in the embedded player, and a link to a real video file is
   * downloaded and saved as a .mov (see lib/link-video).
   */
  link: string;
}

/** What a Drive file needs to be put on the class shelf. */
interface ShareableFile {
  kind: MediaKind;
  title: string;
  mimeType: string;
  driveFileId: string;
  date: string;
}

/** "2.4 MB" style label for Drive file sizes. */
function formatBytes(bytes: number): string {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export default function MediaVault() {
  const { user } = useAuth();
  const vault = useVault();
  const currentName = user?.name ?? "You";
  // The studio's vault, so the heading names it instead of the generic label.
  const studioName = useStudioName();

  const [tab, setTab] = useState<MediaKind>("audio");
  const [query, setQuery] = useState("");
  const [openFolder, setOpenFolder] = useState<string | null>(null);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [form, setForm] = useState<UploadForm>(() => ({
    title: "",
    folderId: ROOT,
    link: "",
  }));
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  /** The clip waiting for a yes before it is re-saved smaller. */
  const [shrinkTarget, setShrinkTarget] = useState<VaultItem | null>(null);
  /** Why the last upload attempt was refused, shown inside the dialog. */
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [folderDialog, setFolderDialog] = useState<{
    mode: "create" | "rename";
    id?: string;
  } | null>(null);
  const [folderName, setFolderName] = useState("");

  // The folder being moved, and where it is headed (ROOT = top level).
  const [movingFolder, setMovingFolder] = useState<Folder | null>(null);
  const [moveTarget, setMoveTarget] = useState<string>(ROOT);

  // Dragging a file to a new place in the order (teachers and admin only).
  const viewer = useViewerIsStaff();
  const canArrange = viewer.isStaff;
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropOnId, setDropOnId] = useState<string | null>(null);

  const [editing, setEditing] = useState<VaultItem | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editFolder, setEditFolder] = useState<string>(ROOT);

  const [playing, setPlaying] = useState<MediaItem | null>(null);

  // The Google Drive folder picker: which folder is open, and its contents.
  const [drivePickerOpen, setDrivePickerOpen] = useState(false);
  const [driveBrowse, setDriveBrowse] = useState<DriveBrowse | null>(null);
  const [driveTrail, setDriveTrail] = useState<
    { id: string | null; name: string }[]
  >([{ id: null, name: "My Drive" }]);
  const [loadingDrive, setLoadingDrive] = useState(false);
  // The Drive folder id currently being imported (whole folder + subfolders).
  const [busyDriveFolder, setBusyDriveFolder] = useState<string | null>(null);
  // The single Drive file being added, so its button cannot be pressed twice.
  const [busyDriveFile, setBusyDriveFile] = useState<string | null>(null);

  // ------------------------------------------------------------ google drive
  const navigate = useNavigate();
  const location = useLocation();
  const driveStatus = useQuery(api.drive.status);
  const driveAuthUrl = useAction(api.drive.authUrl);
  const disconnectDriveVault = useAction(api.drive.disconnectVault);
  const startDriveUpload = useAction(api.drive.startUpload);
  const finishDriveUpload = useAction(api.drive.finishUpload);
  const cancelDriveUpload = useAction(api.drive.cancelUpload);
  const ensureStudioFolder = useAction(api.drive.ensureStudioFolder);
  const removeFromDrive = useAction(api.drive.remove);
  const disconnectDrive = useAction(api.drive.disconnect);
  const browseDrive = useAction(api.drive.browse);
  const listDriveSubtree = useAction(api.drive.listSubtree);
  const resolveDriveFile = useAction(api.drive.fileUrl);
  // The class archive: one Drive that every upload lands in. Falls back to the
  // caller's own Drive when the admin has not connected it yet.
  const vaultDrive = driveStatus?.vaultConnected === true;
  const personalDrive = driveStatus?.configured === true && driveStatus.connected;
  const driveReady =
    driveStatus?.configured === true && (vaultDrive || personalDrive);

  // A studio's Drive folder is made as soon as its vault is opened, not only
  // with the first upload. Quiet on failure: an upload still creates it.
  const askedStudioFolder = useRef(false);
  useEffect(() => {
    if (askedStudioFolder.current) return;
    if (!driveReady || !vault.classCode) return;
    askedStudioFolder.current = true;
    void ensureStudioFolder({ code: vault.classCode }).catch(() => {
      // The next upload creates the folder instead.
    });
  }, [driveReady, ensureStudioFolder, vault.classCode]);

  // Class-shared media: the deployment holds the list, the bytes live in the
  // uploader's Drive, so every member of the class sees the same shelf.
  const sharedMedia = useQuery(api.vault.classMedia, {
    code: vault.classCode ?? "",
  });
  const addSharedMedia = useMutation(api.vault.addShared);
  const renameSharedMedia = useMutation(api.vault.renameShared);
  const removeSharedMedia = useAction(api.vault.removeShared);

  // Report the result of the OAuth round-trip, then tidy the URL.
  useEffect(() => {
    const result = readDriveResult(new URLSearchParams(location.search));
    if (!result) return;
    if (result === "connected") toast.success("Google Drive connected.");
    else if (result === "denied") toast.error("Google Drive access was not granted.");
    else toast.error("Could not connect Google Drive. Try again.");
    navigate(stripDriveResult(new URL(window.location.href)), { replace: true });
  }, [location.search, navigate]);

  const handleConnectDrive = async () => {
    try {
      const { url } = await driveAuthUrl({
        returnTo: "/dashboard/vault",
        origin: window.location.origin,
      });
      connectDrive({ url });
    } catch (error) {
      console.error("Drive connect error:", error);
      toast.error(
        error instanceof Error ? error.message : "Could not start the Drive connection.",
      );
    }
  };

  /** Connect a Drive account to hold the class archive (admin only). */
  const handleConnectVault = async () => {
    try {
      const { url } = await driveAuthUrl({
        returnTo: "/dashboard/vault",
        origin: window.location.origin,
        mode: "vault",
      });
      connectDrive({ url });
    } catch (error) {
      console.error("Class vault connect error:", error);
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not start the class Drive connection.",
      );
    }
  };

  const handleDisconnectVault = async () => {
    try {
      const result = await disconnectDriveVault({});
      if (!result.ok) {
        toast.error("Only the admin can disconnect the class vault.");
        return;
      }
      toast.success("Class vault disconnected.");
    } catch (error) {
      console.error("Class vault disconnect error:", error);
      toast.error("Could not disconnect the class vault.");
    }
  };

  const handleDisconnectDrive = async () => {
    try {
      await disconnectDrive({});
      toast.success("Google Drive disconnected.");
    } catch (error) {
      console.error("Drive disconnect error:", error);
      toast.error("Could not disconnect Google Drive.");
    }
  };

  /** Everything on the shelf: the class's uploads plus this browser's files. */
  const allMedia = useMemo(
    () => vaultItems(vault.media, sharedMedia?.ok ? sharedMedia.items : []),
    [vault.media, sharedMedia],
  );

  /**
   * True when this browser keeps its own row for the file as well — a Drive
   * import sits in this browser's folders and on the class shelf at once.
   */
  const isLocalCopy = (item: MediaItem) =>
    vault.media.some((media) => media.id === item.id);

  /**
   * How much media is still stored in this browser (base64 data URLs).
   *
   * localStorage is small and shared with everything else the app remembers —
   * a full quota makes saves fail silently, including the session and settings.
   * Uploads go to Drive now, so this only counts what is left over.
   */
  const browserMediaBytes = useMemo(
    () =>
      allMedia
        .filter((item) => item.storage === "persistent" && item.src.startsWith("data:"))
        .reduce((total, item) => total + item.src.length * 0.75, 0),
    [allMedia],
  );

  /** Drive file ids already shown in the vault, so they aren't imported twice. */
  const importedDriveIds = useMemo(
    () =>
      new Set(
        allMedia
          .map((m) => m.driveFileId)
          .filter((id): id is string => Boolean(id)),
      ),
    [allMedia],
  );

  /** Open a Drive folder (null = the top of My Drive) and list one level. */
  const loadDriveFolder = async (
    folderId: string | null,
    trail: { id: string | null; name: string }[],
  ) => {
    setLoadingDrive(true);
    try {
      setDriveBrowse(await browseDrive(folderId ? { folderId } : {}));
      setDriveTrail(trail);
    } catch (error) {
      console.error("Drive browse failed:", error);
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not read that folder on Google Drive.",
      );
      setDrivePickerOpen(false);
    } finally {
      setLoadingDrive(false);
    }
  };

  const openDrivePicker = () => {
    setDriveBrowse(null);
    setDrivePickerOpen(true);
    void loadDriveFolder(null, [{ id: null, name: "My Drive" }]);
  };

  /** Step into a folder from the picker. */
  const enterDriveFolder = (folder: DriveBrowseFolder) => {
    void loadDriveFolder(folder.id, [
      ...driveTrail,
      { id: folder.id, name: folder.name },
    ]);
  };

  /** Jump back to a breadcrumb along the picker's path. */
  const goToDriveCrumb = (index: number) => {
    const crumb = driveTrail[index];
    void loadDriveFolder(crumb.id, driveTrail.slice(0, index + 1));
  };

  /**
   * One Drive file as a vault row, or null when it is neither audio nor video.
   *
   * Photos and documents have no player here, and guessing "audio" for them is
   * what filed three HEIC photos as tracks that could never play.
   */
  const toImportFile = (
    file: DriveBrowseFile | DriveSubtreeFile,
    folderKey: string | null,
  ): DriveImportFile | null => {
    const kind = driveKind(file.mimeType, file.name);
    if (!kind) return null;
    return {
      title: file.name.replace(/\.[^.]+$/, "") || file.name,
      kind,
      mimeType: file.mimeType,
      size: file.size,
      driveFileId: file.fileId,
      folderKey,
      performer: currentName,
      uploadedBy: currentName,
      date: today(),
    };
  };

  /**
   * Put Drive imports on the class shelf as well.
   *
   * A file picked from Google Drive stays in the importer's own Drive — only
   * its id is recorded — so the class plays it with that account's stored
   * token, the same way an upload made before the class archive was connected
   * is served. Imports used to be listed in this browser alone, so a folder a
   * teacher added from Drive never reached their students.
   *
   * Returns how many files the class can now see.
   */
  const shareImported = useCallback(
    async (files: ShareableFile[]) => {
      const code = vault.classCode;
      if (!code || files.length === 0) return 0;

      // One call per file: a big folder import still finishes quickly because
      // the Convex client sends them over the same connection.
      const results = await Promise.allSettled(
        files.map((file) =>
          addSharedMedia({
            code,
            kind: file.kind,
            title: file.title,
            mimeType: file.mimeType,
            driveFileId: file.driveFileId,
            date: file.date,
            // The bytes are in the importer's Drive, not the class archive.
            owner: "uploader",
          }),
        ),
      );

      let failed = 0;
      let reason: string | null = null;
      for (const result of results) {
        if (result.status === "rejected") {
          failed++;
          continue;
        }
        if (!result.value.ok) {
          failed++;
          reason = reason ?? result.value.error;
        }
      }
      if (failed > 0) {
        toast.error(
          `${failed} of ${files.length} Drive file${
            files.length === 1 ? "" : "s"
          } could not be shared with the class${
            reason ? ` — ${reason}` : ""
          }. They stay in your own vault.`,
        );
      }
      return files.length - failed;
    },
    [addSharedMedia, vault.classCode],
  );

  /**
   * Drive-backed files that exist only in this browser — an import, or an
   * upload from before the class shelf existed — are shared once when the page
   * opens, so the class can play what is already in the vault.
   */
  const sharedLocalFiles = useRef(false);
  useEffect(() => {
    if (sharedLocalFiles.current) return;
    if (!vault.classCode || sharedMedia === undefined || !sharedMedia.ok) return;
    const known = new Set<string>();
    for (const item of sharedMedia.items) {
      if (item.driveFileId) known.add(item.driveFileId);
    }
    const missing = vault.media.filter(
      (item) =>
        item.driveFileId &&
        // Only files this account put here: another account's Drive file
        // cannot be read with this account's token.
        item.uploadedBy === currentName &&
        !known.has(item.driveFileId),
    );
    if (missing.length === 0) return;
    sharedLocalFiles.current = true;
    void shareImported(
      missing.map((item) => ({
        kind: item.kind,
        title: item.title,
        mimeType: item.mimeType,
        driveFileId: item.driveFileId!,
        date: item.date,
      })),
    );
  }, [currentName, shareImported, sharedMedia, vault.classCode, vault.media]);

  /**
   * Re-save a Drive video in a format every browser plays.
   *
   * An import only records a Drive file id, so the bytes stay where they are —
   * which means a phone's HEVC `.mov` keeps failing in Chrome. Reading it,
   * converting it here, and keeping the converted copy in the class archive is
   * the only way to fix that. Anything already fine, too big to convert, or
   * unreadable is left exactly as it was.
   */
  const repairDriveVideo = async (
    file: DriveBrowseFile | DriveSubtreeFile,
    report: (message: string, fraction: number | null) => void,
  ) => {
    const unchanged = {
      driveFileId: file.fileId,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      converted: false,
      note: undefined as string | undefined,
    };
    if (driveKind(file.mimeType, file.name) !== "video") return unchanged;

    const callbacks = {
      startUpload: startDriveUpload,
      finishUpload: finishDriveUpload,
      cancelUpload: cancelDriveUpload,
      // The copy is uploaded here, so the bar can move while it goes.
      onProgress: (fraction: number) =>
        report("Uploading the playable copy…", fraction),
    };

    try {
      const resolved = await resolveDriveFile({ fileId: file.fileId });
      if (!resolved?.url) return unchanged;

      // Every video is looked at, not only the big ones: a small HEVC clip is
      // just as unplayable on a Windows PC, and only the container says so.
      {
        const {
          canShrinkVideo,
          checkShrinkVideo,
          shrinkVideo,
          shouldConvert,
          sizeText,
        } = await import("@/lib/shrink-video");

        // A large file is not automatically a slow one, and a small one is not
        // automatically playable. Both are read out of the container first.
        report(`Checking whether “${file.name}” needs converting…`, null);
        const verdict = await checkShrinkVideo(
          { kind: "url", url: resolved.url, size: file.size },
          file.name,
        );
        // "Not inspected" is not "fine": nothing was read, so the clip is
        // converted rather than assumed playable and added untouched.
        if (shouldConvert(verdict, file.size)) {
          if (!canShrinkVideo()) {
            report(
              `${verdict.reason}. This browser cannot shrink it, so it is added as it is.`,
              null,
            );
            return unchanged;
          }
          const hevc = verdict.codec === "hevc";
          report(
            hevc
              ? `Converting HEVC to H.264 so it plays on Windows too…`
              : `Shrinking “${file.name}” to 1080p…`,
            null,
          );
          const shrunk = await shrinkVideo(
            { kind: "url", url: resolved.url, size: file.size },
            file.name,
            report,
          );
          report("Saving the playable copy…", null);
          const stored = await uploadFileToDrive(
            shrunk.file,
            shrunk.file.name,
            callbacks,
            classUpload ? vault.classCode : null,
          );
          return {
            driveFileId: stored.fileId,
            name: shrunk.file.name,
            mimeType: "video/mp4",
            size: shrunk.file.size,
            converted: true,
            note: `${hevc ? "Converted to H.264" : "Shrunk"} at ${
              shrunk.height
            }p — ${sizeText(shrunk.after)} instead of ${sizeText(
              shrunk.before,
            )}.`,
          };
        }
        // Big and already fine: reading the whole thing here would blow the
        // in-memory converter, and there is nothing to gain from it.
        if (file.size >= MAX_LINK_BYTES) {
          report(`${verdict.reason} — added as it is.`, null);
          return unchanged;
        }
      }

      report(`Reading “${file.name}”…`, null);
      const response = await fetch(resolved.url);
      if (!response.ok) return unchanged;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const prepared = await playableVideoFile(
        new File([bytes], file.name, { type: file.mimeType || "video/mp4" }),
        report,
      );
      if (!prepared.converted) return unchanged;

      // The original stays in Drive untouched; the playable copy lands in the
      // class archive when it is connected, so every member can play it.
      const stored = await uploadFileToDrive(
        prepared.file,
        prepared.file.name,
        callbacks,
        classUpload ? vault.classCode : null,
      );
      return {
        driveFileId: stored.fileId,
        name: prepared.file.name,
        mimeType: "video/quicktime",
        size: prepared.file.size,
        converted: true,
        note: "Re-saved as a playable .mov.",
      };
    } catch (error) {
      console.error("Drive video conversion failed:", error);
      // Never let a clip that needed converting be added with no word about
      // it: the note is shown in the toast that follows the import.
      const reason = (error instanceof Error ? error.message : String(error ?? ""))
        .trim()
        .replace(/\.$/, "")
        .slice(0, 160);
      return {
        ...unchanged,
        note: `“${file.name}” was added as it is${
          reason ? ` — ${reason}` : ""
        }. It may not play in Chrome or Edge.`,
      };
    }
  };

  /** Vault import payload for a Drive folder and everything inside it (deep). */
  const buildSubtreePayload = async (
    rootId: string,
    report: (
      message: string,
      fraction: number | null,
      extra?: { position?: number; total?: number },
    ) => void,
  ) => {
    const subtree = await listDriveSubtree({ folderId: rootId });
    const keyOf = new Map<string, string>();
    const folders: DriveImportFolder[] = subtree.folders.map((folder) => {
      const key = `k-${folder.id}`;
      keyOf.set(folder.id, key);
      return {
        key,
        name: folder.name,
        parentKey:
          folder.parentId === null
            ? null
            : (keyOf.get(folder.parentId) ?? null),
      };
    });
    const pending = subtree.files.filter(
      (file) => !importedDriveIds.has(file.fileId),
    );
    const files: DriveImportFile[] = [];
    let skipped = 0;
    for (const [index, file] of pending.entries()) {
      // A photo or a document is not vault media: importing it would create a
      // row nothing can play.
      if (!driveKind(file.mimeType, file.name)) {
        skipped += 1;
        continue;
      }
      const repaired = await repairDriveVideo(file, (message, fraction) =>
        report(message, fraction, {
          position: index + 1,
          total: pending.length,
        }),
      );
      const entry = toImportFile(
        {
          ...file,
          fileId: repaired.driveFileId,
          name: repaired.name,
          mimeType: repaired.mimeType,
          size: repaired.size,
        },
        file.parentId === null ? null : (keyOf.get(file.parentId) ?? null),
      );
      if (entry) files.push(entry);
    }
    return { folders, files, skipped };
  };

  /** Add a whole Drive folder — subfolders and files — to the vault. */
  const handleAddDriveFolder = async (folder: DriveBrowseFolder) => {
    setBusyDriveFolder(folder.id);
    const job = startMediaJob({
      kind: "import",
      title: folder.name,
      message: "Reading the folder…",
    });
    try {
      const { folders, files, skipped } = await buildSubtreePayload(
        folder.id,
        job.report,
      );
      const result = importFromDrive(folders, files, openFolder);
      const sharedCount = await shareImported(files);
      job.succeed(
        `Added ${result.media} file${result.media === 1 ? "" : "s"}.`,
      );
      toast.success(
        `Added “${folder.name}” — ${result.media} file${
          result.media === 1 ? "" : "s"
        } in ${result.folders} folder${result.folders === 1 ? "" : "s"}.${
          sharedCount > 0 ? " Their files are on the class shelf too." : ""
        }${skippedPhrase(skipped)}`,
      );
    } catch (error) {
      console.error("Drive folder import failed:", error);
      job.fail(
        error instanceof Error
          ? error.message
          : "Could not import that folder from Google Drive.",
      );
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not import that folder from Google Drive.",
      );
    } finally {
      setBusyDriveFolder(null);
    }
  };

  const handleAddDriveFile = async (file: DriveBrowseFile) => {
    if (!driveKind(file.mimeType, file.name)) {
      toast.error(
        `“${file.name}” is a photo or a document. The vault holds audio and video only.`,
      );
      return;
    }
    setBusyDriveFile(file.fileId);
    const job = startMediaJob({
      kind: "import",
      title: file.name,
      message: "Checking the video…",
    });
    try {
      const repaired = await repairDriveVideo(file, job.report);
      const entry = toImportFile(
        {
          ...file,
          fileId: repaired.driveFileId,
          name: repaired.name,
          mimeType: repaired.mimeType,
          size: repaired.size,
        },
        null,
      );
      if (!entry) {
        job.fail("That file has no audio or video in it, so it was not added.");
        return;
      }
      const imported = [entry];
      importFromDrive([], imported, openFolder);
      const sharedCount = await shareImported(imported);
      job.succeed(`Added “${repaired.name}” to the vault.`);
      toast.success(
        `Added “${repaired.name}” to the vault${
          sharedCount > 0 ? " — everyone in your class can play it" : ""
        }.${repaired.note ? ` ${repaired.note}` : ""}`,
      );
      // Shrinking makes a copy in the archive; the file it came from is still
      // where it was, so say so instead of quietly doubling their storage.
      if (repaired.converted) {
        toast.info(
          "The original file is still in your Drive — delete it there if you don't need it.",
          { duration: 15000 },
        );
      }
    } catch (error) {
      console.error("Drive file import failed:", error);
      job.fail(
        error instanceof Error
          ? error.message
          : "Could not add that file from Google Drive.",
      );
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not add that file from Google Drive.",
      );
    } finally {
      setBusyDriveFile(null);
    }
  };

  /** Add every folder and file shown at the current Drive level. */
  const handleImportAll = async () => {
    const foldersAtLevel = driveBrowse?.folders ?? [];
    const filesAtLevel = (driveBrowse?.files ?? []).filter(
      (file) => !importedDriveIds.has(file.fileId),
    );
    if (foldersAtLevel.length === 0 && filesAtLevel.length === 0) {
      toast.info("This folder has nothing new to add.");
      return;
    }
    setLoadingDrive(true);
    const job = startMediaJob({
      kind: "import",
      title: "Google Drive",
      message: "Reading the folder…",
    });
    try {
      const folders: DriveImportFolder[] = [];
      const files: DriveImportFile[] = [];
      let skipped = 0;
      for (const folder of foldersAtLevel) {
        const payload = await buildSubtreePayload(folder.id, job.report);
        folders.push(...payload.folders);
        files.push(...payload.files);
        skipped += payload.skipped;
      }
      for (const [index, file] of filesAtLevel.entries()) {
        if (!driveKind(file.mimeType, file.name)) {
          skipped += 1;
          continue;
        }
        const repaired = await repairDriveVideo(file, (message, fraction) =>
          job.report(message, fraction, {
            position: index + 1,
            total: filesAtLevel.length,
          }),
        );
        const entry = toImportFile(
          {
            ...file,
            fileId: repaired.driveFileId,
            name: repaired.name,
            mimeType: repaired.mimeType,
            size: repaired.size,
          },
          null,
        );
        if (entry) files.push(entry);
      }
      const result = importFromDrive(folders, files, openFolder);
      const sharedCount = await shareImported(files);
      job.succeed(
        `Added ${result.media} file${result.media === 1 ? "" : "s"}.`,
      );
      toast.success(
        `Added ${result.media} file${result.media === 1 ? "" : "s"} in ${
          result.folders
        } folder${result.folders === 1 ? "" : "s"} from Google Drive.${
          sharedCount > 0 ? " Their files are on the class shelf too." : ""
        }${skippedPhrase(skipped)}`,
      );
      setDrivePickerOpen(false);
    } catch (error) {
      console.error("Drive import failed:", error);
      job.fail(
        error instanceof Error
          ? error.message
          : "Could not import from Google Drive.",
      );
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not import from Google Drive.",
      );
    } finally {
      setLoadingDrive(false);
    }
  };

  const driveFolders = driveBrowse?.folders ?? [];
  const driveFiles = driveBrowse?.files ?? [];
  const levelPendingCount =
    driveFolders.length +
    driveFiles.filter((file) => !importedDriveIds.has(file.fileId)).length;

  const currentFolder = vault.folders.find((f) => f.id === openFolder) ?? null;
  const trail = folderPath(vault.folders, openFolder);
  const subfolders = childFolders(vault.folders, openFolder);
  const sorted = useMemo(
    () => orderMedia(allMedia, vault.mediaOrder),
    [allMedia, vault.mediaOrder],
  );

  // Full folder path for a file ("Varnam project / Jathis"), so a search can
  // match the folder a file lives in as well as its own details.
  const folderPathFor = (item: MediaItem) =>
    item.folderId
      ? folderPath(vault.folders, item.folderId)
          .map((f) => f.name)
          .join(" ")
      : "";

  const matchesQuery = (item: MediaItem) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [item.title, item.piece, item.talam, item.ragam, folderPathFor(item)]
      .filter(Boolean)
      .some((v) => v!.toLowerCase().includes(q));
  };

  // "All files" shows every file, including the ones kept inside a folder;
  // opening a folder narrows the list down to just that folder.
  const inFolder = mediaForFolderView(sorted, openFolder);
  const audioItems = inFolder.filter(
    (m) => m.kind === "audio" && matchesQuery(m),
  );
  const videoItems = inFolder.filter(
    (m) => m.kind === "video" && matchesQuery(m),
  );

  const countIn = (folderId: string) =>
    vault.media.filter((m) => m.folderId === folderId).length;

  const subfolderCount = (folderId: string) =>
    childFolders(vault.folders, folderId).length;

  /**
   * Tag each file with the folder it lives in, or with who can see it — a
   * class upload versus one that only exists on this device.
   */
  const folderLabelFor = (item: VaultItem) => {
    if (openFolder === null) {
      const folder = vault.folders.find((f) => f.id === item.folderId)?.name;
      if (folder) return folder;
    }
    return item.sharedId ? "Class vault" : "This device only";
  };

  const openUpload = () => {
    setForm({ title: "", folderId: openFolder ?? ROOT, link: "" });
    setFile(null);
    setUploadError(null);
    setUploadOpen(true);
  };

  /** "7.4 MB" label for the size limits in the upload dialog. */
  const megabytes = (bytes: number) =>
    `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;

  /**
   * An upload that will land in the class shelf. Class files have no folder:
   * folders live in this browser, so another member's copy would point at a
   * folder they don't have.
   */
  const classUpload = driveReady && Boolean(vault.classCode);

  /**
   * Store an upload in the signed-in account's Google Drive whenever it is
   * connected, and fall back to browser storage only for files that fit.
   *
   * The old fallback kept anything over 4 MB as a session-only blob URL, which
   * looked uploaded and then vanished on reload — a whole studio recording
   * gone without a word. So a file too big for this browser is now refused
   * with an explanation instead of being quietly sessioned.
   */
  const storeUpload = async (
    file: File,
    name: string,
    report?: (message: string, fraction: number | null) => void,
  ): Promise<{
    src: string;
    storage: "persistent" | "session" | "drive";
    driveFileId?: string;
    target?: "vault" | "uploader";
  }> => {
    if (driveReady) {
      try {
        // The browser uploads straight to Google via a resumable session, so
        // the file never passes through a Convex function.
        const result = await uploadFileToDrive(
          file,
          name,
          {
            startUpload: startDriveUpload,
            finishUpload: finishDriveUpload,
            cancelUpload: cancelDriveUpload,
            onProgress: (fraction) =>
              report?.("Uploading to Google Drive…", fraction),
          },
          // A class upload lands in its studio's folder of the archive.
          classUpload ? vault.classCode : null,
        );
        report?.("Finishing the upload…", null);
        if (result.url) cacheDriveUrl(result.fileId, result.url);
        return {
          src: `drive:${result.fileId}`,
          storage: "drive",
          driveFileId: result.fileId,
          target: result.target,
        };
      } catch (error) {
        console.error("Drive upload failed:", error);
        // Drive's own reason is the useful part: a full Drive, an expired
        // connection and a refused permission all need different fixes, and the
        // size of the file is not the reason any of them happened.
        const reason = (
          error instanceof Error ? error.message.trim() : String(error ?? "")
        ).replace(/\.$/, "");
        if (file.size > MAX_PERSISTENT_BYTES) {
          throw new Error(
            `${reason}. At ${megabytes(
              file.size,
            )} the file is too big to keep in this browser instead, so nothing was saved.`,
          );
        }
        toast.error(
          `${reason}. For now it is saved to this browser only.`,
        );
      }
    } else if (file.size > MAX_PERSISTENT_BYTES) {
      throw new Error(
        `This file is ${megabytes(
          file.size,
        )}, and this browser can only keep ${megabytes(
          MAX_PERSISTENT_BYTES,
        )} per upload. ${
          driveStatus?.canManageVault
            ? "Connect the class vault above and upload again — it will go straight to that Drive."
            : "Ask your teacher to connect the class vault, then upload again (or pick a smaller file)."
        }`,
      );
    }

    return await storeFile(file);
  };

  /**
   * Store an upload and put it on the shelf.
   *
   * A connected Drive takes the file — the class vault when there is one, so
   * every member sees it — and only a browser that cannot reach Drive keeps
   * its own copy. Shared by a chosen file and a converted link, which is an
   * ordinary file by the time it arrives here.
   */
  const publishUpload = async (
    chosen: File,
    title: string,
    kind: MediaKind,
    report?: (message: string, fraction: number | null) => void,
    /** The folder it belongs in; defaults to the one picked in the dialog. */
    folderId?: string | null,
  ): Promise<{ driveFileId?: string }> => {
    const mimeType =
      chosen.type || (kind === "audio" ? "audio/*" : "video/*");
    const targetFolder =
      folderId === undefined
        ? form.folderId === ROOT
          ? null
          : form.folderId
        : folderId;

    // Every account stores in its own Drive when connected; the helper falls
    // back to this browser only when the file fits there.
    const stored = await storeUpload(chosen, chosen.name || title, report);

    // A Drive upload belongs to the class shelf, so every member sees it.
    // Only that shared row is written — adding a local copy as well would
    // show the uploader the same clip twice.
    const shared =
      stored.storage === "drive" && stored.driveFileId && vault.classCode
        ? await addSharedMedia({
            code: vault.classCode,
            kind,
            title,
            mimeType,
            driveFileId: stored.driveFileId,
            date: today(),
            owner: stored.target ?? "uploader",
          })
        : null;

    if (shared?.ok) {
      toast.success(
        `${kind === "audio" ? "Track" : "Clip"} added to the class vault — everyone can play it.`,
      );
      return { driveFileId: stored.driveFileId };
    }

    addMedia({
      kind,
      title,
      folderId: targetFolder,
      // Username identifies the account throughout the app (logs, folders,
      // leaderboard), so use the whole account name here too.
      performer: currentName,
      uploadedBy: currentName,
      date: today(),
      src: stored.src,
      storage: stored.storage,
      mimeType,
      ...(stored.driveFileId ? { driveFileId: stored.driveFileId } : {}),
    });

    if (shared && !shared.ok) {
      toast.error(
        `Saved to your Drive, but not shared with the class — ${shared.error}`,
      );
    } else if (stored.storage === "drive") {
      toast.success(
        `${kind === "audio" ? "Track" : "Clip"} saved to your Google Drive. Join a class to share uploads with everyone.`,
      );
    } else if (stored.storage === "session") {
      toast.info(
        "Large file kept for this session only — smaller files persist after refresh.",
      );
    } else {
      toast.success(
        `${kind === "audio" ? "Track" : "Clip"} added to this device's vault.`,
      );
    }
    return { driveFileId: stored.driveFileId };
  };

  /**
   * Turn a link to a video file into a .mov on the shelf.
   *
   * The download and the QuickTime conversion run in this browser, so what
   * reaches Drive is an ordinary file — playable, downloadable and deletable
   * exactly like a chosen upload.
   */
  const addLinkedFile = async (link: string) => {
    const title = form.title.trim();
    if (!title) {
      toast.error("Give this video a title.");
      return;
    }

    setSaving(true);
    setUploadError(null);
    const job = startMediaJob({
      kind: "upload",
      title,
      message: "Reading the video…",
    });
    try {
      const mov = await linkToMovFile(link, title, job.report);
      job.report("Saving the clip…", null);
      await publishUpload(mov, title, "video", job.report);
      job.succeed("Added to the vault.");
      setUploadOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message.trim() : "";
      job.fail(message || "Could not convert that link. Try another one.");
      setUploadError(message || "Could not convert that link. Try another one.");
    } finally {
      setSaving(false);
    }
  };

  const handleUpload = async (event: FormEvent) => {
    event.preventDefault();

    // A pasted YouTube link becomes a shelf entry with no file behind it, so it
    // skips the Drive/browser storage path entirely: the player is embedded.
    // Any other link has to point at a real video file, which is downloaded
    // and converted to .mov before being stored like any upload.
    const link = form.link.trim();
    if (link) {
      const videoId = youtubeIdFrom(link);
      if (!videoId) {
        await addLinkedFile(link);
        return;
      }
      const linkTitle = form.title.trim();
      if (!linkTitle) {
        toast.error("Give this video a title.");
        return;
      }

      setSaving(true);
      setUploadError(null);
      try {
        const mimeType = "video/youtube";

        // The link is also written into Drive as a small text file, so the
        // address is not lost if the vault row or this browser's copy goes.
        // Playback still uses the embedded player.
        let linkFileId: string | undefined;
        let linkOwner: "vault" | "uploader" | undefined;
        if (driveReady) {
          try {
            const safeTitle =
              linkTitle
                .replace(/[\\/:*?"<>|]/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 80) || "YouTube link";
            const backup = new File(
              [`${linkTitle}\n${link}\n`],
              `${safeTitle} (YouTube link).txt`,
              { type: "text/plain" },
            );
            const storedLink = await uploadFileToDrive(
              backup,
              backup.name,
              {
                startUpload: startDriveUpload,
                finishUpload: finishDriveUpload,
                cancelUpload: cancelDriveUpload,
              },
              classUpload ? vault.classCode : null,
            );
            linkFileId = storedLink.fileId;
            linkOwner = storedLink.target;
          } catch (error) {
            console.error("Saving the YouTube link to Drive failed:", error);
            toast.warning(
              `The video is added, but the link could not be copied to Drive (${
                error instanceof Error ? error.message : "unknown error"
              }).`,
              { duration: 12000 },
            );
          }
        }

        const shared = vault.classCode
          ? await addSharedMedia({
              code: vault.classCode,
              kind: "video",
              title: linkTitle,
              mimeType,
              youtubeId: videoId,
              date: today(),
              ...(linkFileId
                ? { driveFileId: linkFileId, owner: linkOwner ?? "uploader" }
                : {}),
            })
          : null;

        if (shared?.ok) {
          toast.success(
            "YouTube video added to the class vault — everyone can play it.",
          );
        } else {
          addMedia({
            kind: "video",
            title: linkTitle,
            folderId: form.folderId === ROOT ? null : form.folderId,
            performer: currentName,
            uploadedBy: currentName,
            date: today(),
            src: `youtube:${videoId}`,
            storage: "youtube",
            mimeType,
            youtubeId: videoId,
            ...(linkFileId ? { driveFileId: linkFileId } : {}),
          });
          if (shared && !shared.ok) {
            toast.error(
              `Added to this device, but not shared with the class — ${shared.error}`,
            );
          } else {
            toast.success("YouTube video added to this device's vault.");
          }
        }

        setFile(null);
        setUploadOpen(false);
      } catch (error) {
        const message = error instanceof Error ? error.message.trim() : "";
        setUploadError(message || "Could not add that link. Try again.");
      } finally {
        setSaving(false);
      }
      return;
    }

    if (!file) {
      toast.error("Choose a file to upload first.");
      return;
    }
    if (!form.title.trim()) {
      toast.error("Give this file a title.");
      return;
    }

    const kind = detectKind(file);
    if (!kind) {
      setUploadError(
        "That is a photo or a document. The vault holds audio and video only.",
      );
      return;
    }

    setSaving(true);
    setUploadError(null);
    // The job is what the corner card follows, so the conversion and the upload
    // stay visible even if this dialog is closed or another page is opened.
    const job = startMediaJob({
      kind: "upload",
      title: form.title.trim() || file.name,
      message: "Checking the video…",
    });
    const report = job.report;
    try {
      let stored = file;
      // A clip too big for the in-memory converter is shrunk in chunks instead,
      // so a 4K recording is saved as something that streams smoothly. Nothing
      // is stored until the smaller file exists, so this never uses more space.
      if (kind === "video") {
        try {
          // Loaded on demand: the converter is large and only videos use it.
          const {
            canShrinkVideo,
            checkShrinkVideo,
            shrinkVideo,
            shouldConvert,
            sizeText,
          } = await import("@/lib/shrink-video");

          // A big file is not automatically a slow one — and a small one is not
          // automatically playable, because HEVC needs a codec a Windows PC may
          // not have. The container answers both in a few ranged reads.
          report("Checking whether this clip needs converting…", null);
          const verdict = await checkShrinkVideo(
            { kind: "blob", blob: file },
            file.name,
          );
          // "Not inspected" is not "fine": nothing was read, so the clip is
          // converted rather than assumed playable and saved untouched.
          if (shouldConvert(verdict, file.size)) {
            if (!canShrinkVideo()) {
              report(
                `${verdict.reason}. This browser cannot shrink it, so it is saved as it is.`,
                null,
              );
            } else {
              // Said before it starts, not after: this takes minutes.
              const hevc = verdict.codec === "hevc";
              toast.info(
                hevc
                  ? `“${file.name}” is HEVC, which Windows PCs and many Android phones cannot play, so it is being converted to H.264 now. Keep this tab open until it finishes.`
                  : verdict.inspected
                    ? `“${file.name}” is ${sizeText(
                        file.size,
                      )} — shrinking it to 1080p now so it plays smoothly. Keep this tab open until it finishes.`
                    : `${verdict.reason}. Converting it to 1080p in software so it plays everywhere — this can take a while, so keep this tab open.`,
                { duration: 15000 },
              );
              report(
                hevc
                  ? "Converting HEVC to H.264 — keep this tab open…"
                  : verdict.inspected
                    ? `Shrinking ${sizeText(file.size)} to 1080p — keep this tab open…`
                    : `${verdict.reason} — converting it here…`,
                null,
              );
              const shrunk = await shrinkVideo(
                { kind: "blob", blob: file },
                file.name,
                report,
              );
              stored = shrunk.file;
              report(
                hevc
                  ? `Converted to ${sizeText(shrunk.after)} — saving it…`
                  : `Shrunk to ${sizeText(shrunk.after)} — saving it…`,
                null,
              );
              toast.success(
                hevc
                  ? `Converted to H.264 at ${shrunk.height}p — it plays on Windows and Android now.`
                  : `Shrunk to ${shrunk.height}p — ${sizeText(
                      shrunk.after,
                    )} instead of ${sizeText(shrunk.before)}.`,
              );
            }
          } else if (file.size >= MAX_LINK_BYTES) {
            // Big, and already fine: there is nothing to gain from re-encoding.
            report(`${verdict.reason} — saving it as it is.`, null);
            toast.info(`${verdict.reason} — no need to shrink it.`);
          }
        } catch (error) {
          console.error("Shrinking failed:", error);
          toast.warning(
            error instanceof Error
              ? `${error.message} Saving it as it is.`
              : "Could not shrink this video; saving it as it is.",
            { duration: 12000 },
          );
        }
      }
      if (stored === file) {
        // Every video is re-saved so it plays in every browser — a phone's .mov
        // is exactly what Chrome refuses to decode. A clip that cannot be
        // converted is still stored, with a warning that it may not play.
        const prepared = await playableVideoFile(file, report);
        if (prepared.warning) {
          toast.warning(prepared.warning, { duration: 10000 });
        }
        stored = prepared.file;
      }
      await publishUpload(
        stored,
        form.title.trim(),
        detectKind(stored) ?? kind,
        report,
      );
      job.succeed(`${kind === "audio" ? "Track" : "Clip"} saved to the vault.`);
      setUploadOpen(false);
    } catch (error) {
      // Keep the dialog open with the file still chosen, so a connected Drive
      // can be retried without picking the recording again.
      const message =
        error instanceof Error ? error.message.trim() : "";
      job.fail(message || "Could not read that file. Try another one.");
      setUploadError(
        message || "Could not read that file. Try another one.",
      );
    } finally {
      setSaving(false);
    }
  };

  /**
   * Re-save an oversized class clip at 1080p.
   *
   * The smaller file is published first, and only once it is safely stored is
   * the original row — and the original bytes in Drive — removed. A failure at
   * any point therefore leaves the clip exactly as it was, and the vault never
   * ends up using more space than it started with.
   */
  const runShrink = async (item: VaultItem) => {
    if (!item.driveFileId) {
      toast.error("This clip has no file behind it to shrink.");
      return;
    }
    // Loaded on demand: the converter is large and most visits never shrink.
    const { canShrinkVideo, checkShrinkVideo, shrinkVideo, sizeText } =
      await import("@/lib/shrink-video");
    if (!canShrinkVideo()) {
      toast.error(
        "This browser cannot convert video. Try Safari, Chrome or Edge on a computer.",
      );
      return;
    }

    setShrinkTarget(null);
    const job = startMediaJob({
      kind: "shrink",
      title: item.title,
      message: "Reading the video from Google Drive…",
    });
    const report = job.report;
    try {
      const resolved = await resolveDriveFile({ fileId: item.driveFileId });
      if (!resolved?.url) {
        throw new Error("Could not read that file from Google Drive.");
      }

      // Asking for a shrink is not a reason to re-encode something that is
      // already fine; say so instead of spending several minutes on it.
      const verdict = await checkShrinkVideo(
        { kind: "url", url: resolved.url },
        item.title,
      );
      if (verdict.inspected && !verdict.needed) {
        job.succeed(`${verdict.reason} — nothing to do.`);
        toast.info(`${verdict.reason} — no need to shrink it.`);
        return;
      }
      // A clip this device cannot read is downloaded and converted in software
      // rather than sent elsewhere — a Drive file gets the same treatment as a
      // chosen one, which is the whole point of the slow path.
      report(
        verdict.codec === "hevc"
          ? "Converting HEVC to H.264 so it plays everywhere…"
          : verdict.inspected
            ? "Shrinking to 1080p…"
            : `${verdict.reason} — downloading it to convert here…`,
        null,
      );
      const shrunk = await shrinkVideo(
        { kind: "url", url: resolved.url },
        item.title,
        report,
      );

      report("Saving the smaller file…", null);
      // Its own folder, not the one left over in the upload dialog: shrinking a
      // clip must not move it to the top level.
      const published = await publishUpload(
        shrunk.file,
        item.title,
        "video",
        report,
        item.folderId ?? null,
      );

      // Only now is the old clip expendable.
      if (item.sharedId) {
        const result = await removeSharedMedia({ id: item.sharedId });
        if (!result.ok) {
          job.fail(
            `Shrunk to ${sizeText(shrunk.after)}, but the old copy could not be removed (${
              result.error ?? "unknown error"
            }).`,
          );
          toast.error(
            `Shrunk to ${sizeText(shrunk.after)}, but the old copy could not be removed (${
              result.error ?? "unknown error"
            }). Both are in the vault for now.`,
          );
          return;
        }
        const localCopy = vault.media.find(
          (m) => m.driveFileId === item.driveFileId,
        );
        if (localCopy) removeMedia(localCopy.id);
      } else {
        removeMedia(item.id);
        try {
          await removeFromDrive({ fileId: item.driveFileId });
        } catch (error) {
          console.error("Drive delete failed:", error);
          job.fail(
            "Shrunk, but the original could not be deleted from Drive.",
          );
          toast.error(
            "Shrunk, but the original could not be deleted from Drive — both copies are there for now.",
          );
          return;
        }
      }

      // A class clip is published as a shared row, and shared rows have no
      // folder — so the row that lives in the folder is recreated for the new
      // file. A clip that only ever lived here was written straight into its
      // folder above, so this does nothing for it.
      if (
        item.folderId &&
        published.driveFileId &&
        !vault.media.some((m) => m.driveFileId === published.driveFileId)
      ) {
        addMedia({
          kind: "video",
          title: item.title,
          folderId: item.folderId,
          performer: item.performer,
          uploadedBy: item.uploadedBy,
          date: item.date,
          src: `drive:${published.driveFileId}`,
          storage: "drive",
          mimeType: "video/mp4",
          driveFileId: published.driveFileId,
        });
      }

      job.succeed(
        `Now ${shrunk.height}p — ${sizeText(shrunk.after)} instead of ${sizeText(
          shrunk.before,
        )}.`,
      );
      toast.success(
        `“${item.title}” is now ${shrunk.height}p — ${sizeText(shrunk.after)}.`,
      );
    } catch (error) {
      console.error("Shrink failed:", error);
      const raw =
        error instanceof Error ? error.message : "Could not shrink that video.";
      // "Error fetching …: 403 Forbidden" is Drive refusing the read, not a
      // broken clip — say what that means and when it clears.
      const reason = explainRefusedRead(raw) ?? raw;
      job.fail(reason);
      toast.error(reason, { duration: 15000 });
    }
  };

  const handleDelete = async (item: VaultItem) => {
    if (item.sharedId) {
      if (item.canRemove === false) {
        toast.error("Only the uploader or a teacher can remove this file.");
        return;
      }
      const result = await removeSharedMedia({ id: item.sharedId });
      if (!result.ok) {
        toast.error(result.error ?? "Could not remove that file.");
        return;
      }
      // An upload from before the vault was shared also has a local row; drop
      // it too, or its dead tile would reappear now the shared one is gone.
      const localCopy = item.driveFileId
        ? vault.media.find((m) => m.driveFileId === item.driveFileId)
        : undefined;
      if (localCopy) removeMedia(localCopy.id);
      toast.success(`Removed “${item.title}” from the class vault.`);
      return;
    }

    removeMedia(item.id);
    if (item.driveFileId) {
      try {
        await removeFromDrive({ fileId: item.driveFileId });
      } catch (error) {
        console.error("Drive delete failed:", error);
      }
    }
    toast.success(`Removed “${item.title}” from the vault.`);
  };

  const openEdit = (item: VaultItem) => {
    if (item.sharedId && item.canRemove === false) {
      toast.error("Only the uploader or a teacher can rename this file.");
      return;
    }
    setEditing(item);
    setEditTitle(item.title);
    setEditFolder(item.folderId ?? ROOT);
  };

  const handleEditSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const title = editTitle.trim();
    if (!title) {
      toast.error("Give this file a title.");
      return;
    }

    if (editing.sharedId) {
      // Renaming a class upload changes it for everyone in the class.
      const result = await renameSharedMedia({
        id: editing.sharedId,
        title,
      });
      if (!result.ok) {
        toast.error(result.error ?? "Could not rename that file.");
        return;
      }
      // A Drive import also has a row in this browser's vault, which is where
      // its folder lives — move that copy too, so the layout follows.
      if (isLocalCopy(editing)) {
        updateMedia(editing.id, {
          folderId: editFolder === ROOT ? null : editFolder,
        });
      }
    } else {
      updateMedia(editing.id, {
        title,
        folderId: editFolder === ROOT ? null : editFolder,
      });
    }
    setEditing(null);
    toast.success("File updated.");
  };

  const openCreateFolder = () => {
    setFolderName("");
    setFolderDialog({ mode: "create" });
  };

  const openRenameFolder = (folder: Folder) => {
    setFolderName(folder.name);
    setFolderDialog({ mode: "rename", id: folder.id });
  };

  const handleFolderSubmit = (event: FormEvent) => {
    event.preventDefault();
    const name = folderName.trim();
    if (!name) {
      toast.error("Give the folder a name.");
      return;
    }
    if (folderDialog?.mode === "rename" && folderDialog.id) {
      renameFolder(folderDialog.id, name);
      toast.success("Folder renamed.");
    } else {
      // New folders are created inside whatever folder is currently open.
      addFolder(name, openFolder);
      toast.success(
        currentFolder
          ? `Folder created inside “${currentFolder.name}”.`
          : "Folder created.",
      );
    }
    setFolderDialog(null);
  };

  // --------------------------------------------------------- tile ordering
  const handleDragStart = (
    event: DragEvent<HTMLButtonElement>,
    item: MediaItem,
  ) => {
    setDraggingId(item.id);
    event.dataTransfer.effectAllowed = "move";
    // Firefox only begins a drag when some data is set.
    event.dataTransfer.setData("text/plain", item.title);
  };

  const handleTileDragOver = (
    event: DragEvent<HTMLDivElement>,
    item: MediaItem,
  ) => {
    if (!canArrange || !draggingId || draggingId === item.id) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropOnId !== item.id) setDropOnId(item.id);
  };

  const handleTileDrop = (
    event: DragEvent<HTMLDivElement>,
    item: MediaItem,
  ) => {
    event.preventDefault();
    const dragged = draggingId;
    setDraggingId(null);
    setDropOnId(null);
    if (!canArrange || !dragged || dragged === item.id) return;
    reorderMedia(dragged, item.id);
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setDropOnId(null);
  };

  /** The grip a teacher drags; students never see it. */
  const reorderHandle = (item: VaultItem, tone: "row" | "overlay") =>
    canArrange && (!item.sharedId || isLocalCopy(item)) ? (
      <button
        type="button"
        draggable
        onDragStart={(event) => handleDragStart(event, item)}
        onDragEnd={handleDragEnd}
        aria-label={`Reorder ${item.title}`}
        title="Drag to reorder"
        className={
          tone === "row"
            ? "flex size-7 cursor-grab items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground active:cursor-grabbing"
            : "flex size-7 cursor-grab items-center justify-center rounded-md bg-black/35 text-white backdrop-blur-sm transition-colors hover:bg-black/55 active:cursor-grabbing"
        }
      >
        <GripVertical className="size-4" />
      </button>
    ) : undefined;

  const tileClass = (item: MediaItem) =>
    `rounded-xl transition-all ${
      draggingId === item.id ? "opacity-50" : ""
    } ${
      dropOnId === item.id
        ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
        : ""
    }`;

  const openMoveFolder = (folder: Folder) => {
    setMoveTarget(folder.parentId ?? ROOT);
    setMovingFolder(folder);
  };

  // Moving a folder to where it already is does nothing, so the dialog's
  // button stays disabled until a different destination is picked.
  const moveIsNoop =
    movingFolder !== null &&
    (movingFolder.parentId ?? null) ===
      (moveTarget === ROOT ? null : moveTarget);

  const handleMoveFolder = (event: FormEvent) => {
    event.preventDefault();
    if (!movingFolder || moveIsNoop) return;
    const target = moveTarget === ROOT ? null : moveTarget;
    if (!moveFolder(movingFolder.id, target)) {
      toast.error("A folder can't be moved inside itself.");
      return;
    }
    const destination = target
      ? vault.folders.find((f) => f.id === target) ?? null
      : null;
    toast.success(
      destination
        ? `Moved “${movingFolder.name}” into “${destination.name}”.`
        : `Moved “${movingFolder.name}” to the top level.`,
    );
    setMovingFolder(null);
  };

  const handleDeleteFolder = (folder: Folder) => {
    const subtree = folderSubtreeIds(vault.folders, folder.id);
    const doomed = new Set(subtree);
    const moved = vault.media.filter(
      (m) => m.folderId && doomed.has(m.folderId),
    ).length;
    const nested = subtree.length - 1;
    removeFolder(folder.id);
    if (openFolder && doomed.has(openFolder)) setOpenFolder(null);
    const parts = [
      moved > 0
        ? `${moved} file${moved === 1 ? "" : "s"} moved to All files`
        : null,
      nested > 0
        ? `${nested} subfolder${nested === 1 ? "" : "s"} removed`
        : null,
    ].filter(Boolean);
    toast.success(
      parts.length > 0 ? `Folder deleted — ${parts.join(", ")}.` : "Folder deleted.",
    );
  };

  const setField = (key: keyof UploadForm, value: string) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      {/* ------------------------------------------ google drive status */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${
              driveReady
                ? "bg-gold/25 text-gold-foreground"
                : "bg-muted text-muted-foreground"
            }`}
          >
            <HardDrive className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium">
              {vaultDrive
                ? "Class vault · Google Drive"
                : personalDrive
                  ? "Stored in your Google Drive"
                  : "Storage: this browser"}
            </p>
            <p className="text-xs text-muted-foreground sm:truncate">
              {driveStatus === undefined
                ? "Checking Google Drive…"
                : !driveStatus.configured
                  ? "Google Drive isn't configured on this deployment yet."
                  : vaultDrive
                    ? `Every class upload lands in ${
                        driveStatus.vaultEmail ?? "the class Drive"
                      } — and everyone in the class can play it.`
                    : driveStatus.canManageVault
                      ? "Connect a Google Drive as the class vault, so every upload the class makes lands in one place."
                      : "No class vault is connected yet — ask your teacher or admin to connect one."}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {driveStatus?.configured && !vaultDrive && driveStatus.canManageVault && (
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              onClick={() => void handleConnectVault()}
            >
              <LinkIcon className="size-4" />
              Connect class vault
            </Button>
          )}
          {driveStatus?.configured &&
            vaultDrive &&
            driveStatus.canManageVault &&
            !personalDrive && (
              // Only staff can connect a Drive, and this one is just for
              // browsing their own files into the vault ("Add from Drive").
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0"
                title="Connect again if clips say your Drive needs reconnecting, or to import folders from your own Drive"
                onClick={() => void handleConnectDrive()}
              >
                <LinkIcon className="size-4" />
                Connect my Drive
              </Button>
            )}
          {driveStatus?.configured && vaultDrive && driveStatus.canManageVault && (
            // Every class upload lives in this Drive; disconnecting hides the
            // whole class shelf, so this is a deliberate two-step action.
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                >
                  <Unplug className="size-4" />
                  Disconnect class vault
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    Disconnect the class vault?
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    The files stay in that Drive, but nobody in the class —
                    including you — will be able to play them until it is
                    connected again.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep connected</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleDisconnectVault()}>
                    Disconnect
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          {/* Students are never offered a Drive connection: uploads go to the
              class vault, and class clips play without one. The only control
              they may need is undoing a connection made before this. */}
          {driveStatus?.configured &&
            !driveStatus.canManageVault &&
            personalDrive && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => void handleDisconnectDrive()}
              >
                <Unplug className="size-4" />
                Disconnect my Drive
              </Button>
            )}
        </div>
      </div>

      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <nav className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            <button
              type="button"
              onClick={() => setOpenFolder(null)}
              className="rounded px-1 py-0.5 transition-colors hover:text-foreground"
            >
              All files
            </button>
            {trail.map((folder, index) => (
              <Fragment key={folder.id}>
                <ChevronRight className="size-3 shrink-0" />
                {index === trail.length - 1 ? (
                  <span className="truncate px-1 font-medium text-foreground">
                    {folder.name}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => setOpenFolder(folder.id)}
                    className="rounded px-1 py-0.5 transition-colors hover:text-foreground"
                  >
                    {folder.name}
                  </button>
                )}
              </Fragment>
            ))}
          </nav>
          <h1 className="mt-1 truncate text-2xl font-bold tracking-tight sm:text-3xl">
            {currentFolder ? currentFolder.name : (studioName ?? "Media Vault")}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Practice tracks and dance clips, shared with everyone in your class.
          </p>
        </div>
        <div data-tour="vault-actions" className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={openCreateFolder}>
            <FolderPlus />
            New folder
          </Button>
          {/* Staff only: importing browses YOUR Drive, which needs a personal
              connection — the class vault is not the same account. If that
              connection is missing, the button starts it instead of vanishing. */}
          {driveStatus?.configured && driveStatus.canManageVault && (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                personalDrive ? openDrivePicker() : void handleConnectDrive()
              }
              title={
                personalDrive
                  ? "Import files and folders from your own Google Drive (files are shared with your class)"
                  : "Connect your own Google Drive to import from it — this is not the class vault"
              }
            >
              <HardDrive />
              Add from Drive
            </Button>
          )}
          <Button type="button" onClick={openUpload}>
            <UploadCloud />
            Upload a file
          </Button>
        </div>
      </header>

      {/* -------------------------------------------------------- folders */}
      <section data-tour="vault-folders" className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold tracking-tight">
          {openFolder === null ? "Folders" : "Subfolders"}
        </h2>
        {subfolders.length === 0 ? (
          <p className="rounded-xl border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
            {openFolder === null
              ? "No folders yet — create one to group your clips."
              : "No subfolders in here — use New folder to add one inside this folder."}
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {subfolders.map((folder) => (
              <div
                key={folder.id}
                className="flex items-center gap-1.5 rounded-xl border border-border/70 bg-card px-3 py-2.5 transition-colors hover:border-primary/40"
              >
                <button
                  type="button"
                  onClick={() => setOpenFolder(folder.id)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-gold/25 text-gold-foreground">
                    <FolderIcon className="size-4" />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">
                      {folder.name}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {countIn(folder.id)} file
                      {countIn(folder.id) === 1 ? "" : "s"}
                      {subfolderCount(folder.id) > 0 &&
                        ` · ${subfolderCount(folder.id)} folder${
                          subfolderCount(folder.id) === 1 ? "" : "s"
                        }`}
                    </span>
                  </span>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Move ${folder.name}`}
                  className="shrink-0 text-muted-foreground"
                  onClick={() => openMoveFolder(folder)}
                >
                  <FolderInput className="size-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Rename ${folder.name}`}
                  className="shrink-0 text-muted-foreground"
                  onClick={() => openRenameFolder(folder)}
                >
                  <Pencil className="size-4" />
                </Button>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Delete ${folder.name}`}
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        Delete “{folder.name}”?
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        The folder and any folders nested inside it are
                        removed. Files in them move back to All files — nothing
                        is deleted.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => handleDeleteFolder(folder)}
                      >
                        Delete folder
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            ))}
          </div>
        )}
      </section>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as MediaKind)}
        className="gap-4"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <TabsList data-tour="vault-tabs">
            <TabsTrigger value="audio" className="gap-1.5">
              <Music2 className="size-4" />
              Audios
              <Badge variant="secondary" className="ml-1 px-1.5 tabular-nums">
                {inFolder.filter((m) => m.kind === "audio").length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="video" className="gap-1.5">
              <Video className="size-4" />
              Videos
              <Badge variant="secondary" className="ml-1 px-1.5 tabular-nums">
                {inFolder.filter((m) => m.kind === "video").length}
              </Badge>
            </TabsTrigger>
          </TabsList>

          <div data-tour="vault-search" className="relative w-full sm:max-w-xs">
            <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by title, item, or folder…"
              className="pl-9"
              aria-label="Search media by title, item, or folder"
            />
          </div>
        </div>

        {canArrange && inFolder.length > 1 && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <GripVertical className="size-3.5 shrink-0" />
            Drag a file’s handle onto another file to set the order — teachers
            and admin decide what the class sees first.
          </p>
        )}

        {/* ---------------------------------------------------- audio */}
        <TabsContent value="audio" className="flex flex-col gap-4">
          {audioItems.length === 0 ? (
            <EmptyVault
              kind="audio"
              action={openUpload}
              filtered={Boolean(query)}
              inFolder={currentFolder !== null}
            />
          ) : (
            <div className="flex flex-col gap-3">
              {audioItems.map((item) => (
                <div
                  key={item.id}
                  onDragOver={(event) => handleTileDragOver(event, item)}
                  onDrop={(event) => handleTileDrop(event, item)}
                  className={tileClass(item)}
                >
                  <MediaRow
                    item={item}
                    dragHandle={reorderHandle(item, "row")}
                    folderLabel={folderLabelFor(item)}
                    onPlay={setPlaying}
                    onEdit={openEdit}
                    onDelete={handleDelete}
                  />
                </div>
              ))}
            </div>
          )}
        </TabsContent>

        {/* ---------------------------------------------------- video */}
        <TabsContent value="video" className="flex flex-col gap-4">
          {videoItems.length === 0 ? (
            <EmptyVault
              kind="video"
              action={openUpload}
              filtered={Boolean(query)}
              inFolder={currentFolder !== null}
            />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {videoItems.map((item) => (
                <div
                  key={item.id}
                  onDragOver={(event) => handleTileDragOver(event, item)}
                  onDrop={(event) => handleTileDrop(event, item)}
                  className={tileClass(item)}
                >
                  <VideoCard
                    item={item}
                    dragHandle={reorderHandle(item, "overlay")}
                    folderLabel={folderLabelFor(item)}
                    onOpen={setPlaying}
                    onEdit={openEdit}
                    onDelete={handleDelete}
                  />
                </div>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      {browserMediaBytes > 2 * 1024 * 1024 && (
        <p className="rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-xs text-muted-foreground">
          About {megabytes(browserMediaBytes)} of media is still stored in this
          browser. A full browser store makes NatyaVault forget settings and
          sign you out, so delete the files marked “This device only” that you
          no longer need.
        </p>
      )}

      <p className="text-xs text-muted-foreground">
        {vaultDrive
          ? "Uploads land in the class vault Drive and appear for everyone in your class, on any device."
          : driveReady
            ? "Uploads go to the NatyaVault folder in your own Google Drive and are shared with your class."
            : driveStatus?.configured
            ? driveStatus.canManageVault
              ? `Connect the class vault so uploads land in Drive. Until then, files up to ${megabytes(
                  MAX_PERSISTENT_BYTES,
                )} stay in this browser.`
              : `Uploads stay in this browser until the class vault is connected — up to ${megabytes(
                  MAX_PERSISTENT_BYTES,
                )} per file.`
            : `Uploads are kept in this browser: files up to ${megabytes(
                MAX_PERSISTENT_BYTES,
              )} persist, anything larger needs Google Drive.`}
      </p>

      {/* ------------------------------------------------- upload dialog */}
      <Dialog
        open={uploadOpen}
        onOpenChange={(open) => {
          if (!open) setUploadOpen(false);
        }}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add media</DialogTitle>
            <DialogDescription>
              Audios or videos for practice
              {!driveReady
                ? "."
                : vaultDrive
                  ? ", saved to the class vault."
                  : vault.classCode
                    ? ", saved to your Google Drive and shared with your class."
                    : ", saved to your Google Drive."}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleUpload} className="flex flex-col gap-4">
            <label className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed bg-muted/40 px-4 py-6 text-center transition-colors hover:bg-muted">
              <UploadCloud className="size-5 text-muted-foreground" />
              <span className="max-w-full truncate text-sm font-medium">
                {file ? file.name : "Choose a file"}
              </span>
              <span className="text-xs text-muted-foreground">
                MP3, WAV, M4A, MP4, MOV…
              </span>
              <input
                type="file"
                className="sr-only"
                accept="audio/*,video/*"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setUploadError(null);
                }}
              />
            </label>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="media-link">or a link</Label>
              <Input
                id="media-link"
                value={form.link}
                onChange={(e) => {
                  setField("link", e.target.value);
                  setUploadError(null);
                }}
                placeholder="https://youtu.be/… or https://…/clip.mp4"
                inputMode="url"
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                A YouTube link is played inside NatyaVault — the video is not
                downloaded, but the link itself is saved in Drive too, so it is
                not lost. A link that points straight at a video file is
                downloaded and saved as a QuickTime{" "}
                <span className="font-medium">.mov</span>.
              </p>
            </div>

            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="media-title">Title</Label>
                <Input
                  id="media-title"
                  value={form.title}
                  onChange={(e) => setField("title", e.target.value)}
                  placeholder="e.g. Alarippu — full run"
                  required
                />
              </div>

              {!classUpload && (
                <div className="flex flex-col gap-1.5">
                  <Label>Folder</Label>
                  <FolderPicker
                    folders={vault.folders}
                    value={form.folderId === ROOT ? null : form.folderId}
                    onChange={(folderId) =>
                      setField("folderId", folderId ?? ROOT)
                    }
                  />
                </div>
              )}
            </div>

            {/* Where a file lands — a YouTube link has nothing to store. */}
            {!youtubeIdFrom(form.link.trim()) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <HardDrive className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">
                {vaultDrive
                  ? `Lands in the class vault${
                      driveStatus?.vaultEmail
                        ? ` (${driveStatus.vaultEmail})`
                        : ""
                    } — everyone in your class can play it.`
                  : driveReady
                    ? "Goes to the NatyaVault folder in your own Google Drive and is shared with your class."
                    : driveStatus?.configured
                    ? `No Drive connected — files up to ${megabytes(
                        MAX_PERSISTENT_BYTES,
                      )} stay in this browser; larger ones need Drive.`
                    : `Kept in this browser only — up to ${megabytes(
                        MAX_PERSISTENT_BYTES,
                      )} per file.`}
              </span>
              {/* Only staff can connect a Drive; students just get the size
                  limits and the class vault when it exists. */}
              {!driveReady &&
                driveStatus?.configured &&
                driveStatus.canManageVault && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="shrink-0"
                    onClick={() => void handleConnectVault()}
                  >
                    <LinkIcon className="size-3.5" />
                    Connect class vault
                  </Button>
                )}
            </div>
            )}

            {file &&
              detectKind(file) === "video" &&
              file.size >= MAX_LINK_BYTES && (
                <div className="flex flex-col gap-1 rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">
                    This clip is {megabytes(file.size)}. It is checked on the
                    way in, and shrunk to 1080p only if it is too heavy to play
                    smoothly — or converted to H.264 if it is HEVC, so Windows
                    and Android can play it too.
                  </p>
                  <p>
                    If it does need shrinking, that happens on this device, so
                    keep this tab open until the bar in the corner finishes —
                    the screen is held awake while it runs, and “Run in
                    background” gets the dialog out of the way without stopping
                    it. The smaller file is what gets saved, so the vault uses
                    less space, not more.
                  </p>
                </div>
              )}

            {uploadError && (
              <p className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                {uploadError}
              </p>
            )}

            <DialogFooter className="gap-2 sm:gap-0">
              {saving ? (
                <>
                  <p className="mr-auto text-[11px] leading-snug text-muted-foreground">
                    It carries on in the corner if you close this.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    className="cursor-pointer"
                    onClick={() => setUploadOpen(false)}
                  >
                    <Minimize2 className="size-4" />
                    Run in background
                  </Button>
                  <Button type="submit" disabled>
                    Working…
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setUploadOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit">Upload</Button>
                </>
              )}
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ------------------------------------------------- folder dialog */}
      <Dialog
        open={folderDialog !== null}
        onOpenChange={(open) => {
          if (!open) setFolderDialog(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {folderDialog?.mode === "rename" ? "Rename folder" : "New folder"}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleFolderSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="folder-name">Folder name</Label>
              <Input
                id="folder-name"
                value={folderName}
                onChange={(e) => setFolderName(e.target.value)}
                placeholder="e.g. Varnam project"
                autoFocus
                required
              />
            </div>
            <DialogFooter className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setFolderDialog(null)}
              >
                Cancel
              </Button>
              <Button type="submit">
                {folderDialog?.mode === "rename" ? "Rename" : "Create folder"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* --------------------------------------------- move folder dialog */}
      <Dialog
        open={movingFolder !== null}
        onOpenChange={(open) => {
          if (!open) setMovingFolder(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Move folder</DialogTitle>
            <DialogDescription>
              Choose where “{movingFolder?.name}” goes. Everything inside it —
              subfolders and files — moves with it.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleMoveFolder} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label>Destination</Label>
              <FolderPicker
                folders={vault.folders}
                value={moveTarget === ROOT ? null : moveTarget}
                onChange={(folderId) => setMoveTarget(folderId ?? ROOT)}
                excludeIds={
                  new Set(
                    movingFolder
                      ? folderSubtreeIds(vault.folders, movingFolder.id)
                      : [],
                  )
                }
              />
              <p className="text-xs text-muted-foreground">
                Click a folder to step inside it; the folder you're viewing is
                where it moves. It can't go inside itself.
              </p>
            </div>
            <DialogFooter className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setMovingFolder(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={moveIsNoop}
                title={
                  moveIsNoop ? "Pick a different folder first" : undefined
                }
              >
                Move folder
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* --------------------------------------------------- edit dialog */}
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Edit file</DialogTitle>
            <DialogDescription>
              {editing?.sharedId
                ? "The new name shows for everyone in your class."
                : "Rename it or move it into a folder."}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleEditSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-title">Title</Label>
              <Input
                id="edit-title"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                placeholder="e.g. Alarippu — full run"
                required
              />
            </div>
            {/* A class upload has no folder: everyone's copy of the shelf
                would need the same folder ids, and folders are per browser.
                A Drive import keeps its own local row, so it still moves. */}
            {(!editing?.sharedId || (editing !== null && isLocalCopy(editing))) && (
              <div className="flex flex-col gap-1.5">
                <Label>Folder</Label>
                <FolderPicker
                  folders={vault.folders}
                  value={editFolder === ROOT ? null : editFolder}
                  onChange={(folderId) => setEditFolder(folderId ?? ROOT)}
                />
              </div>
            )}
            <DialogFooter className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setEditing(null)}
              >
                Cancel
              </Button>
              <Button type="submit">Save changes</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* --------------------------------------------- drive folder import */}
      <Dialog
        open={drivePickerOpen}
        onOpenChange={(open) => {
          if (!open) setDrivePickerOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Import from Google Drive</DialogTitle>
            <DialogDescription>
              Browse your whole Drive and add a file, or a whole folder with
              its subfolders, to your vault
              {currentFolder ? ` under “${currentFolder.name}”` : ""}.
            </DialogDescription>
          </DialogHeader>

          {/* Breadcrumb along the picker's path. */}
          <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {driveTrail.map((crumb, index) => {
              const last = index === driveTrail.length - 1;
              return (
                <Fragment key={`${crumb.id ?? "root"}-${index}`}>
                  {index > 0 && <ChevronRight className="size-3 shrink-0" />}
                  <button
                    type="button"
                    className={`max-w-[10rem] truncate rounded px-1 py-0.5 hover:bg-muted ${
                      last ? "font-medium text-foreground" : ""
                    }`}
                    onClick={() => goToDriveCrumb(index)}
                    disabled={last}
                  >
                    {crumb.name}
                  </button>
                </Fragment>
              );
            })}
          </div>

          <div className="max-h-[50vh] overflow-y-auto">
            {loadingDrive && driveBrowse === null ? (
              <p className="px-1 py-8 text-center text-sm text-muted-foreground">
                Reading your Google Drive…
              </p>
            ) : driveFolders.length === 0 && driveFiles.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center">
                <HardDrive className="size-5 text-muted-foreground" />
                <p className="text-sm font-medium">Nothing in this folder</p>
                <p className="text-xs text-muted-foreground">
                  Go up a level, or add files and folders in Google Drive and
                  Refresh.
                </p>
              </div>
            ) : (
              <ul className="flex flex-col gap-2">
                {driveFolders.map((folder) => (
                  <li
                    key={folder.id}
                    className="flex items-center gap-2 rounded-lg border border-border/70 px-2 py-2"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-gold/25 text-gold-foreground">
                      <FolderIcon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {folder.name}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="shrink-0"
                      onClick={() => enterDriveFolder(folder)}
                    >
                      <FolderOpen className="size-4" />
                      Open
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      disabled={busyDriveFolder !== null}
                      onClick={() => void handleAddDriveFolder(folder)}
                    >
                      <Plus className="size-4" />
                      {busyDriveFolder === folder.id ? "Adding…" : "Add"}
                    </Button>
                  </li>
                ))}
                {driveFiles.map((file) => {
                  const inVault = importedDriveIds.has(file.fileId);
                  const kind = driveKind(file.mimeType, file.name);
                  return (
                    <li
                      key={file.fileId}
                      className="flex items-center gap-3 rounded-lg border border-border/70 px-3 py-2"
                    >
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-gold/25 text-gold-foreground">
                        {kind === "video" ? (
                          <Video className="size-4" />
                        ) : (
                          <Music2 className="size-4" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          {file.name}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {kind === "video" ? "Video" : "Audio"}
                          {file.size ? ` · ${formatBytes(file.size)}` : ""}
                        </span>
                      </span>
                      {inVault ? (
                        <Badge variant="secondary" className="shrink-0">
                          In vault
                        </Badge>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="shrink-0"
                          disabled={busyDriveFile !== null}
                          onClick={() => handleAddDriveFile(file)}
                        >
                          <Plus className="size-4" />
                          {busyDriveFile === file.fileId ? "Adding…" : "Add"}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <p className="flex items-start gap-x-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              A video of 250 MB or more is checked as it is added — whether it
              was uploaded here or sent up to Drive first — and shrunk to 1080p
              only if it is too heavy to play smoothly. Anything already fine
              is added untouched. When shrinking is needed it runs in this tab,
              so keep it open until the bar in the corner finishes.
            </span>
          </p>

          <DialogFooter className="gap-2 sm:justify-between">
            <div className="flex items-center gap-1">
              {driveTrail.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => goToDriveCrumb(driveTrail.length - 2)}
                  disabled={loadingDrive}
                >
                  <ArrowLeft className="size-4" />
                  Back
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                onClick={() =>
                  void loadDriveFolder(
                    driveTrail[driveTrail.length - 1]?.id ?? null,
                    driveTrail,
                  )
                }
                disabled={loadingDrive}
              >
                <RefreshCw className="size-4" />
                Refresh
              </Button>
            </div>
            <Button
              type="button"
              onClick={() => void handleImportAll()}
              disabled={loadingDrive || levelPendingCount === 0}
            >
              {levelPendingCount > 1
                ? `Add all (${levelPendingCount})`
                : "Add all"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={shrinkTarget !== null}
        onOpenChange={(open) => {
          if (!open) setShrinkTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Shrink “{shrinkTarget?.title ?? "this clip"}”?</DialogTitle>
            <DialogDescription>
              This re-saves the clip at 1080p, which plays smoothly on any
              connection. The smaller file replaces the original: the 4K
              original is deleted from Google Drive once the new one is saved,
              so you end up with less space used, never more. It runs in this
              tab, so keep it open: on a computer you can switch apps or lock
              the screen and it keeps going, while on a phone locking the
              screen pauses it until you unlock. The screen is held awake while
              it runs, and the corner bar keeps counting even if you move to
              another page — and can be sent to the background with the
              minimise button on it.
            </DialogDescription>
          </DialogHeader>

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="cursor-pointer"
              onClick={() => setShrinkTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className="cursor-pointer"
              onClick={() => {
                if (shrinkTarget) void runShrink(shrinkTarget);
              }}
            >
              <Minimize2 className="size-4" />
              Shrink it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <VideoDialog
        item={playing}
        open={playing !== null}
        onOpenChange={(open) => {
          if (!open) setPlaying(null);
        }}
        onShrink={(item) => {
          // Close the player so the confirmation is the only dialog on screen.
          setPlaying(null);
          setShrinkTarget(item as VaultItem);
        }}
        onEdit={(item) => {
          // Close the player so the edit form is the only dialog on screen.
          setPlaying(null);
          openEdit(item);
        }}
        onDelete={(item) => {
          setPlaying(null);
          void handleDelete(item);
        }}
      />
    </div>
  );
}

function EmptyVault({
  kind,
  action,
  filtered,
  inFolder,
}: {
  kind: MediaKind;
  action: () => void;
  filtered: boolean;
  inFolder: boolean;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed bg-card/60 px-6 py-12 text-center">
      <span className="flex size-11 items-center justify-center rounded-full bg-muted">
        {kind === "audio" ? (
          <Music2 className="size-5 text-muted-foreground" />
        ) : (
          <Video className="size-5 text-muted-foreground" />
        )}
      </span>
      <div>
        <p className="text-sm font-medium">
          {filtered
            ? "Nothing matches that search"
            : inFolder
              ? "This folder is empty"
              : "No media yet"}
        </p>
        <p className="text-xs text-muted-foreground">
          {filtered
            ? "Try a different search."
            : inFolder
              ? "Upload a file straight into this folder."
              : kind === "audio"
                ? "Upload your first practice track."
                : "Upload the first dance clip."}
        </p>
      </div>
      {!filtered && (
        <Button type="button" size="sm" onClick={action}>
          <UploadCloud />
          Upload a file
        </Button>
      )}
    </div>
  );
}
