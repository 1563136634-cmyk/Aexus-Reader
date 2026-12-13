import { finishPresentation, nativePresentationPending } from "./presentationAck";
import { api } from "../api/tauri";
import { prepareNotebookDeparture } from "./useNotebookSession";
import { navigateThen } from "./workspaceNavigation";
import { useAexusStore, type AppRoute } from "./useAexusStore";
import { textFor } from "./i18n";
import { isPresentationRequest, type PresentationRequest } from "../types/presentation";

let requestNumber = 0;

export async function requestPresentation(payload: unknown) {
  const state = useAexusStore.getState();
  const t = textFor(state.settings.language ?? state.settings["ui.language"]);
  if (!isPresentationRequest(payload)) {
    state.showToast(t("无法识别界面请求", "Invalid presentation request"));
    return;
  }
  const number = ++requestNumber;
  const request = payload;
  const native = nativePresentationPending(request);
  const { surface, isPresented, documentID, studySetID, folderID, nodeID } = request;
  const current = state.route;
  const ownsRequest = (route: AppRoute) => {
    const latest = useAexusStore.getState();
    return number === requestNumber && (!native || nativePresentationPending(request))
      && latest.route === route && latest.dbPath === state.dbPath;
  };
  const superseded = () => finishPresentation(request, false, t("界面请求已被替代", "Presentation was superseded"));
  const reject = (message: string) => {
    finishPresentation(request, false, message);
    state.showToast(message);
  };
  if (isPresented) {
    let study = studySetID ? state.studySets.find(s => s.id === studySetID && !s.isTrashed) : null;
    const doc = documentID ? state.documents.find(d => d.id === documentID && !d.isTrashed) : null;
    if ((studySetID && !study) || (documentID && !doc)
      || (study && doc && !study.documentIDs.includes(doc.id))
      || (folderID && !state.folders.some(f => f.id === folderID))) {
      reject(t("找不到指定的文库项目", "The requested library item is unavailable"));
      return;
    }
    const invalidTarget = (nodeID && surface !== "card-editor")
      || (folderID && !surface.startsWith("library-"))
      || (["library-new-folder", "library-rename-folder", "library-sort", "library-filter"].includes(surface) && (study || doc))
      || (surface === "library-new-studyset" && study)
      || (surface === "library-document-info" && (study || folderID))
      || (surface === "library-studyset-info" && (doc || folderID))
      || ((surface === "study-navigator" || surface.startsWith("review-")) && doc);
    if (invalidTarget) {
      reject(t("该面板与指定项目不匹配", "The supplied item does not belong to this panel"));
      return;
    }
    if (surface === "card-editor" && nodeID) {
      // A node-only request may arrive while the library is visible. Resolve its real owner.
      const candidates = study ? [study] : state.studySets.filter(s =>
        !s.isTrashed && (!doc || s.documentIDs.includes(doc.id)));
      try {
        const id = await api.resolveCardOwner(candidates.map(item => item.id), doc?.id ?? null, nodeID);
        if (!ownsRequest(current)) return superseded();
        study = useAexusStore.getState().studySets.find(item => item.id === id && !item.isTrashed);
        if (!study) {
          reject(t("未找到这个脑图节点", "The mind-map topic could not be found"));
          return;
        }
      } catch (error) {
        if (ownsRequest(current)) reject(String(error));
        else superseded();
        return;
      }
    }
    let route: AppRoute = current;
    if (surface.startsWith("library-")) {
      let section: "documents" | "studySets" = current.kind === "library" && current.section === "studySets"
        ? "studySets" : "documents";
      if (study || surface === "library-new-studyset" || surface === "library-studyset-info") section = "studySets";
      if (doc && surface !== "library-new-studyset") section = "documents";
      if ((surface === "library-rename-folder" && !folderID)
        || (surface === "library-document-info" && !doc)
        || (surface === "library-studyset-info" && !study)
        || (surface === "library-move" && [study, doc, folderID].filter(Boolean).length !== 1)) {
        reject(t("请指定要操作的项目", "Choose an item for this action"));
        return;
      }
      route = {kind: "library", section};
    } else if (surface.startsWith("review-")) {
      const owner = study?.id ?? (current.kind === "review" || current.kind === "study" ? current.studySetId : null);
      route = {kind: "review", studySetId: owner};
    } else if (study) {
      route = {kind: "study", studySetId: study.id, initialDocId: doc?.id};
    } else if (doc) {
      route = {kind: "document", documentId: doc.id};
    }
    const needsStudy = ["mindmap-filter", "mindmap-style", "study-navigator", "card-editor"].includes(surface);
    if ((surface === "appearance" && (route.kind === "review" || route.kind === "workbook"))
      || (needsStudy && route.kind !== "study" && !(surface.startsWith("mindmap-") && route.kind === "workbook"))
      || (surface === "card-editor" && !nodeID)
      || (surface === "reader-pen-box" && route.kind !== "document" && route.kind !== "study")) {
      reject(t("请先打开对应的学习集或文档", "Open the relevant study set or document first"));
      return;
    }
    // Recheck ownership both before navigating and after a deferred workbook departure.
    const available = () => {
      const latest = useAexusStore.getState();
      const ownerID = study?.id ?? (route.kind === "study" || route.kind === "review" ? route.studySetId : null);
      const owner = ownerID ? latest.studySets.find(item => item.id === ownerID && !item.isTrashed) : null;
      return (!ownerID || !!owner) && (!folderID || latest.folders.some(item => item.id === folderID))
        && (!documentID || (latest.documents.some(item => item.id === documentID && !item.isTrashed)
          && (!owner || owner.documentIDs.includes(documentID))));
    };
    const unavailable = () => reject(t("找不到指定的文库项目", "The requested library item is unavailable"));
    if (route !== current && current.kind === "review" && useAexusStore.getState().reviewUnsaved &&
      (route.kind !== "review" || route.studySetId !== current.studySetId)) {
      return reject(t("请先保存或关闭当前复习表单编辑。", "Save or close the current review form first."));
    }
    if (route !== current && useAexusStore.getState().backupNeedsReload && !(route.kind === "library" && route.section === "backup")) {
      return reject(t("恢复备份后请先重新载入资料库，再切换到其他页面。", "Reload the library after backup restoration before navigating away."));
    }
    if (route !== current && current.kind === "library" && current.section === "backup" && useAexusStore.getState().backupScheduleUnsaved &&
      !(route.kind === "library" && route.section === "backup")) {
      return reject(t("请先保存或放弃当前本机备份计划的修改。", "Save or discard your backup schedule changes first."));
    }
    if (route !== current && (current.kind === "study" || current.kind === "document")) {
      const ready = await prepareNotebookDeparture();
      if (!ownsRequest(current)) return superseded();
      if (!ready) return reject(t("请先完成或保存当前编辑", "Finish or save the current edit first"));
    }
    if (!available()) return unavailable();
    const present = () => {
      if (!ownsRequest(route)) return superseded();
      if (!available()) return unavailable();
      if (surface.startsWith("library-") && folderID && !["library-move", "library-rename-folder"].includes(surface)) {
        state.setActiveFolderId(folderID);
      }
      deliver(request);
    };
    if (route !== current) navigateThen(route, present, error => {
      if (ownsRequest(route)) reject(error.message);
      else superseded();
    });
    else present();
    return;
  }
  if (!surface.startsWith("library-") && (
    (studySetID && !((current.kind === "study" || current.kind === "review") && current.studySetId === studySetID))
    || (documentID && current.kind === "document" && current.documentId !== documentID))) {
    reject(t("当前面板不属于指定项目", "The active panel belongs to another item"));
    return;
  }
  deliver(request);
}

function deliver(request: PresentationRequest) {
  if (request.surface === "omni-search") useAexusStore.getState().setShowOmniSearch(request.isPresented);
  window.dispatchEvent(new CustomEvent<PresentationRequest>("aexus-presentation", {detail: request}));
}
