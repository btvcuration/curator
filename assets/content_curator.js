// content_curator.js (v4.0.2)
console.log("🟢 [AI Curator] 익스텐션 감지 스크립트 로드됨 (v4.0.2)");
try {
    document.documentElement.dataset.euxpExtVersion = "4.0.2";
} catch (e) {}

window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (!event.data || event.data.type !== "SEND_TO_EUXP") return;

    console.log("🟢 [AI Curator] 엑셀 데이터 수신, 백그라운드로 전달합니다.");

    const notifyReload = () => {
        alert(
            "확장 프로그램이 업데이트되었거나 연결이 끊어졌습니다.\n" +
            "키보드 F5를 눌러 현재 AI Curator 창을 새로고침한 뒤 다시 시도해 주세요!"
        );
    };

    try {
        if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
            notifyReload();
            return;
        }
        chrome.runtime.sendMessage(
            {
                type: "OPEN_EUXP_AND_UPLOAD",
                data: event.data
            },
            (res) => {
                if (chrome.runtime.lastError) {
                    console.error("❌ [AI Curator] 백그라운드 전달 실패:", chrome.runtime.lastError.message);
                    window.postMessage(
                        { type: "EUXP_EXTENSION_ACK", ok: false, error: chrome.runtime.lastError.message },
                        "*"
                    );
                    notifyReload();
                    return;
                }
                window.postMessage(
                    { type: "EUXP_EXTENSION_ACK", ok: true, version: res?.version || "4.0.1" },
                    "*"
                );
            }
        );
    } catch (err) {
        console.error("❌ [AI Curator] 확장 컨텍스트 무효화:", err);
        window.postMessage({ type: "EUXP_EXTENSION_ACK", ok: false, error: err?.message || "context_invalidated" }, "*");
        notifyReload();
    }
});
