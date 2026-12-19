(function (client, react) {
    'use strict';

    function createBrowserFullscreenTarget(element) {
        const document = element.ownerDocument;
        return {
            unavailableReason() {
                const policyDocument = document;
                const policy = policyDocument.permissionsPolicy ?? policyDocument.featurePolicy;
                if (policy?.allowsFeature("fullscreen") === false)
                    return "fullscreen-permission";
                if (typeof element.requestFullscreen !== "function")
                    return "fullscreen-unsupported";
                if (document.fullscreenEnabled === false)
                    return "fullscreen-unavailable";
                return null;
            },
            isFullscreen: () => document.fullscreenElement === element,
            ownsFullscreen: () => document.fullscreenElement !== null &&
                element.contains(document.fullscreenElement),
            request: () => element.requestFullscreen(),
            exit: () => document.exitFullscreen(),
            subscribe(listener) {
                document.addEventListener("fullscreenchange", listener);
                return () => document.removeEventListener("fullscreenchange", listener);
            },
        };
    }
    function createBrowserDownloadBoundary(document) {
        return ({ url, filename }) => {
            const address = new URL(url, document.location.href);
            if (address.origin !== document.location.origin ||
                !["http:", "https:"].includes(address.protocol))
                throw new Error("The original file must use the authenticated Stash origin.");
            const anchor = document.createElement("a");
            anchor.href = address.href;
            anchor.download = filename;
            anchor.hidden = true;
            document.body.appendChild(anchor);
            try {
                anchor.click();
            }
            finally {
                anchor.remove();
            }
        };
    }

    /** The media owner creates this adapter only after an explicit user action. */
    function createBrowserVideoBoundary(document) {
        return {
            create(url, report) {
                const video = document.createElement("video");
                video.className = "glide-native-video";
                video.controls = true;
                video.playsInline = true;
                video.preload = "auto";
                const diagnosisAbort = new AbortController();
                let released = false;
                let diagnosis;
                const unsupported = () => {
                    // Chromium also reports HTTP failures as MEDIA_ERR_SRC_NOT_SUPPORTED.
                    // Check source availability without consuming the video body.
                    const request = document.defaultView?.fetch?.bind(document.defaultView) ??
                        globalThis.fetch;
                    diagnosis ??= request(url, {
                        method: "HEAD",
                        signal: diagnosisAbort.signal,
                        cache: "no-store",
                    })
                        .then(async (response) => {
                        // Stash versions with GET-only media routes reject HEAD.
                        if (response.status !== 405 && response.status !== 501)
                            return response.ok;
                        const ranged = await request(url, {
                            headers: { Range: "bytes=0-0" },
                            signal: diagnosisAbort.signal,
                            cache: "no-store",
                        });
                        await ranged.body?.cancel();
                        return ranged.ok;
                    })
                        .catch(() => false);
                    return diagnosis;
                };
                const handlers = new Map();
                const listen = (type, event) => {
                    const handler = () => report(event());
                    handlers.set(type, handler);
                    video.addEventListener(type, handler);
                };
                for (const type of [
                    "play",
                    "playing",
                    "pause",
                    "ended",
                    "waiting",
                ])
                    listen(type, () => ({ type }));
                listen("timeupdate", () => ({
                    type: "timeupdate",
                    value: video.currentTime,
                }));
                listen("progress", () => ({
                    type: "progress",
                    value: video.buffered.length
                        ? video.buffered.end(video.buffered.length - 1)
                        : 0,
                }));
                const onError = async () => {
                    const rejected = video.error?.code === 4 ? await unsupported() : false;
                    if (!released)
                        report({ type: "error", unsupported: rejected });
                };
                handlers.set("error", onError);
                video.addEventListener("error", onError);
                video.src = url;
                return {
                    mount(target) {
                        target.append(video);
                    },
                    async play() {
                        try {
                            await video.play();
                        }
                        catch (error) {
                            if (typeof error === "object" &&
                                error !== null &&
                                "name" in error &&
                                error.name === "NotSupportedError") {
                                const failure = new Error("The native video source is unavailable.");
                                if (await unsupported())
                                    failure.name = "NotSupportedError";
                                throw failure;
                            }
                            throw error;
                        }
                    },
                    release() {
                        released = true;
                        diagnosisAbort.abort();
                        for (const [type, handler] of handlers)
                            video.removeEventListener(type, handler);
                        handlers.clear();
                        video.pause();
                        video.removeAttribute("src");
                        video.load();
                        video.remove();
                    },
                };
            },
        };
    }

    const historyKey = "__glideImageViewer";
    function createBrowserLease(document, events) {
        const instance = new URL(document.querySelector("base")?.getAttribute("href") ?? "/", document.location.origin).href;
        const preferenceKey = `glide-image-viewer:preferences:${instance}`;
        const readViewport = () => ({
            width: document.defaultView?.innerWidth ?? 0,
            height: document.defaultView?.innerHeight ?? 0,
        });
        let viewport = null;
        return {
            preferences: {
                read: () => document.defaultView?.localStorage.getItem(preferenceKey) ?? null,
                write(value) {
                    document.defaultView?.localStorage.setItem(preferenceKey, value);
                },
            },
            visibility: {
                visible: () => !document.hidden,
                subscribe(listener) {
                    document.addEventListener("visibilitychange", listener);
                    return () => document.removeEventListener("visibilitychange", listener);
                },
            },
            video: createBrowserVideoBoundary(document),
            download: createBrowserDownloadBoundary(document),
            viewport: () => viewport ?? readViewport(),
            acquire(session) {
                const body = document.body;
                if (!body ||
                    typeof events?.addEventListener !== "function" ||
                    !document.defaultView) {
                    throw new Error("The required Stash browser capabilities are unavailable.");
                }
                const overflow = body.style.getPropertyValue("overflow");
                const priority = body.style.getPropertyPriority("overflow");
                const window = document.defaultView;
                const resize = () => {
                    viewport = readViewport();
                };
                resize();
                const url = new URL(window.location.href);
                const previousState = window.history.state;
                // getRandomValues also works when Stash is served over LAN HTTP.
                const token = Array.from(window.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
                let ownedState;
                const isCurrent = () => ownedState !== undefined && window.history.state === ownedState;
                const clearMarker = () => {
                    if (!isCurrent())
                        return;
                    const state = { ...window.history.state };
                    delete state[historyKey];
                    window.history.replaceState(state, "", window.location.href);
                };
                let released = false;
                let finishReclaim;
                const detachNavigation = () => {
                    events.removeEventListener("stash:location", onNavigation);
                    window.removeEventListener("pagehide", onNavigation);
                };
                const onNavigation = (event) => {
                    if (event.type === "stash:location" &&
                        event instanceof window.CustomEvent) {
                        const location = event.detail?.data?.location;
                        // Stash replaces the query string when a mounted source changes its
                        // page, display mode, or filters. The source owns collection refresh;
                        // its replacement history entry remains owned by the host.
                        const currentUrl = new URL(window.location.href);
                        if (!released &&
                            location?.pathname === currentUrl.pathname &&
                            currentUrl.pathname === url.pathname &&
                            currentUrl.hash === url.hash)
                            return;
                        if (location && window.location.href === url.href) {
                            if (isCurrent())
                                return;
                            if (finishReclaim &&
                                (window.history.state === previousState ||
                                    (typeof previousState?.key === "string" &&
                                        location.key === previousState.key &&
                                        window.history.state?.key === previousState.key)))
                                return;
                        }
                    }
                    session.close("navigation");
                    finishReclaim?.();
                };
                const onPopState = () => {
                    if (!isCurrent())
                        session.close("history");
                };
                const onKey = (event) => {
                    if (event.defaultPrevented ||
                        event.isComposing ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.key === "Tab")
                        return;
                    const target = event.target;
                    if (target instanceof window.Element &&
                        target.closest("video") &&
                        [
                            " ",
                            "Enter",
                            "ArrowLeft",
                            "ArrowRight",
                            "ArrowUp",
                            "ArrowDown",
                            "Home",
                            "End",
                            "PageUp",
                            "PageDown",
                        ].includes(event.key))
                        return;
                    if (target instanceof window.Element &&
                        target.closest("input, textarea, select, [contenteditable='true'], [role='textbox'], [data-glide-keyboard-owner]"))
                        return;
                    if (target instanceof window.Element &&
                        target.closest(".glide-image-viewer button") &&
                        (event.key === "Enter" || event.key === " "))
                        return;
                    if (event.type === "keydown" && event.key === "Escape") {
                        if (document.fullscreenElement) {
                            event.stopImmediatePropagation();
                            return;
                        }
                        event.preventDefault();
                        session.close("escape");
                    }
                    if (event.type === "keydown" && event.key.toLowerCase() === "f") {
                        event.preventDefault();
                        if (!event.repeat)
                            session.dispatch({ type: "toggle-fullscreen", source: "keyboard" });
                    }
                    if (event.type === "keydown" && event.key.toLowerCase() === "i") {
                        event.preventDefault();
                        session.dispatch({ type: "toggle-information", source: "keyboard" });
                    }
                    if (event.type === "keydown" && event.key === " ") {
                        event.preventDefault();
                        if (!event.repeat)
                            session.dispatch({ type: "toggle-slideshow", source: "keyboard" });
                    }
                    if (event.type === "keydown" &&
                        (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                        event.preventDefault();
                        session.dispatch({
                            type: event.key === "ArrowLeft" ? "previous" : "next",
                            source: "keyboard",
                        });
                    }
                    if (event.key.length === 1 ||
                        [
                            "Escape",
                            "ArrowLeft",
                            "ArrowRight",
                            "ArrowUp",
                            "ArrowDown",
                            "Home",
                            "End",
                            "PageUp",
                            "PageDown",
                        ].includes(event.key))
                        event.stopImmediatePropagation();
                };
                const release = (reason = "unmount") => {
                    if (released)
                        return;
                    released = true;
                    window.removeEventListener("resize", resize, true);
                    viewport = null;
                    for (const name of ["keydown", "keypress", "keyup"])
                        document.removeEventListener(name, onKey, true);
                    window.removeEventListener("popstate", onPopState, true);
                    if (body.style.getPropertyValue("overflow") === "hidden" &&
                        body.style.getPropertyPriority("overflow") === "") {
                        if (overflow)
                            body.style.setProperty("overflow", overflow, priority);
                        else
                            body.style.removeProperty("overflow");
                    }
                    if (!isCurrent()) {
                        detachNavigation();
                        return;
                    }
                    if (["button", "escape", "pull-down", "replaced", "link"].includes(reason)) {
                        return new Promise((resolve) => {
                            finishReclaim = () => {
                                window.removeEventListener("popstate", completed, true);
                                detachNavigation();
                                finishReclaim = undefined;
                                resolve();
                            };
                            const completed = () => {
                                if (!isCurrent())
                                    finishReclaim?.();
                            };
                            window.addEventListener("popstate", completed, true);
                            try {
                                window.history.back();
                            }
                            catch {
                                try {
                                    clearMarker();
                                }
                                finally {
                                    finishReclaim?.();
                                }
                            }
                        });
                    }
                    detachNavigation();
                    clearMarker();
                };
                try {
                    window.addEventListener("resize", resize, true);
                    window.history.pushState({ ...window.history.state, [historyKey]: token }, "", window.location.href);
                    ownedState = window.history.state;
                    body.style.setProperty("overflow", "hidden");
                    for (const name of ["keydown", "keypress", "keyup"])
                        document.addEventListener(name, onKey, true);
                    events.addEventListener("stash:location", onNavigation);
                    window.addEventListener("pagehide", onNavigation);
                    window.addEventListener("popstate", onPopState, true);
                }
                catch (error) {
                    release();
                    throw error;
                }
                return release;
            },
        };
    }

    const renderedPoses = new WeakMap();
    function createBrowserImageMotionBoundary(document) {
        const window = document.defaultView;
        if (!window)
            throw new Error("The image motion window is unavailable.");
        const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
        return {
            now: () => window.performance.now(),
            requestFrame: (callback) => window.requestAnimationFrame(callback),
            cancelFrame: (id) => window.cancelAnimationFrame(id),
            reducedMotion: () => preference?.matches ?? false,
            subscribeInterruption(listener) {
                const visibility = () => {
                    if (document.hidden)
                        listener();
                };
                window.addEventListener("blur", listener);
                document.addEventListener("visibilitychange", visibility);
                preference?.addEventListener("change", listener);
                return () => {
                    window.removeEventListener("blur", listener);
                    document.removeEventListener("visibilitychange", visibility);
                    preference?.removeEventListener("change", listener);
                };
            },
        };
    }
    function createBrowserImageDisplayTarget(node, preview) {
        if (preview) {
            const foreground = createBrowserImageDisplayTarget(node);
            const background = createBrowserImageDisplayTarget(preview);
            return {
                render(pose) {
                    background.render(pose);
                    foreground.render(pose);
                },
                animate: foreground.animate
                    ? (from, to, finish) => {
                        const behind = background.animate?.(from, to, () => { });
                        try {
                            const front = foreground.animate?.(from, to, finish);
                            if (!front)
                                throw new Error("Image animation is unavailable.");
                            return {
                                currentTime: front.currentTime,
                                cancel() {
                                    behind?.cancel();
                                    front.cancel();
                                },
                            };
                        }
                        catch (error) {
                            behind?.cancel();
                            throw error;
                        }
                    }
                    : undefined,
            };
        }
        const transform = (pose) => `translate(-50%, -50%) translate3d(${pose.offset.x}px, ${pose.offset.y}px, 0) rotate(${pose.rotation}deg) scale(${pose.zoom})`;
        return {
            animate: typeof node.animate === "function"
                ? (from, to, finish) => {
                    const animation = node.animate([{ transform: transform(from) }, { transform: transform(to) }], {
                        duration: 180,
                        easing: "cubic-bezier(0.3333333333333333, 1, 0.6666666666666666, 1)",
                        fill: "both",
                    });
                    // Let playback resolve the start time after an idle timeline resumes.
                    animation.onfinish = finish;
                    return {
                        currentTime: () => typeof animation.currentTime === "number"
                            ? animation.currentTime
                            : 0,
                        cancel() {
                            animation.onfinish = null;
                            animation.cancel();
                        },
                    };
                }
                : undefined,
            render(pose) {
                const previous = renderedPoses.get(node);
                if (renderedPoses.has(node) &&
                    (pose === null
                        ? previous === null
                        : previous != null &&
                            previous.width === pose.width &&
                            previous.height === pose.height &&
                            previous.zoom === pose.zoom &&
                            previous.rotation === pose.rotation &&
                            previous.x === pose.offset.x &&
                            previous.y === pose.offset.y))
                    return;
                renderedPoses.set(node, pose
                    ? {
                        width: pose.width,
                        height: pose.height,
                        zoom: pose.zoom,
                        rotation: pose.rotation,
                        x: pose.offset.x,
                        y: pose.offset.y,
                    }
                    : null);
                if (!pose) {
                    for (const property of [
                        "position",
                        "left",
                        "top",
                        "width",
                        "height",
                        "max-width",
                        "max-height",
                        "transform",
                    ])
                        node.style.removeProperty(property);
                    return;
                }
                node.style.position = "absolute";
                node.style.left = "50%";
                node.style.top = "50%";
                node.style.width = `${pose.width}px`;
                node.style.height = `${pose.height}px`;
                node.style.maxWidth = "none";
                node.style.maxHeight = "none";
                node.style.transform = transform(pose);
            },
        };
    }

    const emptyImageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWJiYGBgAAAAAP//XRcpzQAAAAZJREFUAwAADwADJDd96QAAAABJRU5ErkJggg==";
    function createBrowserThumbnailBoundary(document) {
        function prepare(blob, signal, cachedUrl, original = false) {
            const source = cachedUrl ? new URL(cachedUrl, document.baseURI) : null;
            const reusable = source &&
                /^https?:$/.test(source.protocol) &&
                source.origin === document.location.origin
                ? source.href
                : null;
            // decode() eagerly uploads full-size pixels on some GPUs. Opaque JPEGs
            // can instead paint asynchronously over their already decoded thumbnail.
            const deferred = original && !!reusable && blob.type === "image/jpeg";
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                const image = document.createElement("img");
                let released = false;
                function release() {
                    if (released)
                        return;
                    released = true;
                    // A broken-image fallback can stay rooted in Blink's viewport listeners.
                    image.src = emptyImageUrl;
                }
                function detach() {
                    image.onload = null;
                    image.onerror = null;
                    reader.onload = null;
                    reader.onerror = null;
                    signal.removeEventListener("abort", onAbort);
                }
                function onAbort() {
                    detach();
                    if (reader.readyState === FileReader.LOADING)
                        reader.abort();
                    release();
                    reject(new DOMException("Image loading was cancelled.", "AbortError"));
                }
                function complete() {
                    if (released || signal.aborted)
                        return;
                    detach();
                    resolve({
                        url: image.src,
                        width: image.naturalWidth,
                        height: image.naturalHeight,
                        decoding: deferred ? "deferred" : undefined,
                        release,
                    });
                }
                function fail() {
                    detach();
                    release();
                    reject(new Error("The image could not be decoded."));
                }
                image.onload = () => {
                    if (deferred || typeof image.decode !== "function") {
                        complete();
                        return;
                    }
                    try {
                        void image.decode().then(complete, fail);
                    }
                    catch {
                        fail();
                    }
                };
                image.onerror = fail;
                reader.onload = () => {
                    if (typeof reader.result !== "string") {
                        onAbort();
                        return;
                    }
                    // Stash 0.32 allows data: image sources but excludes blob: sources.
                    image.src = reader.result;
                };
                reader.onerror = () => {
                    detach();
                    release();
                    reject(new Error("The image could not be read."));
                };
                signal.addEventListener("abort", onAbort, { once: true });
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                // Use the same-origin cache populated by request(). Unlike a data URL,
                // this also shares decoded images with Stash and later display nodes.
                image.decoding = "async";
                if (reusable)
                    image.src = reusable;
                else
                    reader.readAsDataURL(blob);
            });
        }
        return {
            request: (url, signal) => fetch(url, { signal, credentials: "same-origin" }),
            decode: (blob, signal, cachedUrl) => prepare(blob, signal, cachedUrl),
            prepareOriginal: (blob, signal, cachedUrl) => prepare(blob, signal, cachedUrl, true),
        };
    }

    const imageDocument = client.gql `
  query GlideViewerImage($id: ID!) {
    findImage(id: $id) {
      id title code date photographer details urls rating100 o_counter
      paths { thumbnail preview image }
      visual_files {
        __typename
        ... on ImageFile { id basename path width height size }
        ... on VideoFile { id basename path width height size video_codec }
      }
      performers { id name }
      galleries { id title files { path } folder { path } }
      studio { id name }
      tags { id name }
    }
  }
`;
    const galleryImageDocument = client.gql `
  query GlideGalleryPreview($id: ID!, $index: Int!) {
    findGallery(id: $id) {
      id
      image(index: $index) {
        id title
        paths { thumbnail preview image }
        visual_files {
          __typename
          ... on ImageFile { id basename path width height size }
          ... on VideoFile { id basename path width height size video_codec }
        }
      }
    }
  }
`;
    function createHostDataBoundary(api) {
        const documents = api.GQL;
        const service = api.utils?.StashService;
        if (!documents?.FindImagesDocument ||
            !documents.FindImageDocument ||
            typeof service?.getClient !== "function")
            return undefined;
        return {
            mediaFields: true,
            async galleryImage(id, index, signal) {
                const result = await service.getClient().query({
                    query: galleryImageDocument,
                    variables: { id, index },
                    fetchPolicy: "no-cache",
                    errorPolicy: "none",
                    context: { fetchOptions: { signal }, queryDeduplication: false },
                });
                if (signal.aborted)
                    throw new Error("The gallery preview request was cancelled.");
                return result.data.findGallery?.image ?? null;
            },
            async page(variables, signal) {
                const result = await service
                    .getClient()
                    .query({
                    query: documents.FindImagesDocument,
                    variables,
                    fetchPolicy: "no-cache",
                    errorPolicy: "none",
                    context: { fetchOptions: { signal }, queryDeduplication: false },
                });
                if (signal.aborted)
                    throw new Error("The image page request was cancelled.");
                return {
                    totalCount: result.data.findImages.count,
                    images: result.data.findImages.images,
                };
            },
            async image(id, signal) {
                const result = await service
                    .getClient()
                    .query({
                    query: imageDocument,
                    variables: { id },
                    fetchPolicy: "no-cache",
                    errorPolicy: "none",
                    context: { fetchOptions: { signal }, queryDeduplication: false },
                });
                if (signal.aborted)
                    throw new Error("The image field request was cancelled.");
                return result.data.findImage;
            },
        };
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */

    var defaultAttributes = {
      outline: {
        xmlns: "http://www.w3.org/2000/svg",
        width: 24,
        height: 24,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round"
      },
      filled: {
        xmlns: "http://www.w3.org/2000/svg",
        width: 24,
        height: 24,
        viewBox: "0 0 24 24",
        fill: "currentColor",
        stroke: "none"
      }
    };

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const createReactComponent = (type, iconName, iconNamePascal, iconNode) => {
      const Component = react.forwardRef(
        ({
          color = "currentColor",
          size = 24,
          stroke = 2,
          title,
          className,
          children,
          ...rest
        }, ref) => react.createElement(
          "svg",
          {
            ref,
            ...defaultAttributes[type],
            width: size,
            height: size,
            className: [`tabler-icon`, `tabler-icon-${iconName}`, className].filter(Boolean).join(" "),
            ...type === "filled" ? {
              fill: color
            } : {
              strokeWidth: stroke,
              stroke: color
            },
            ...rest
          },
          [
            title && react.createElement("title", { key: "svg-title" }, title),
            ...iconNode.map(([tag, attrs]) => react.createElement(tag, attrs)),
            ...Array.isArray(children) ? children : [children]
          ]
        )
      );
      Component.displayName = `${iconNamePascal}`;
      return Component;
    };

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$G = [["path", { "d": "M5 12l14 0", "key": "svg-0" }], ["path", { "d": "M13 18l6 -6", "key": "svg-1" }], ["path", { "d": "M13 6l6 6", "key": "svg-2" }]];
    const IconArrowRight = createReactComponent("outline", "arrow-right", "ArrowRight", __iconNode$G);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$F = [["path", { "d": "M6 9l6 6l6 -6", "key": "svg-0" }]];
    const IconChevronDown = createReactComponent("outline", "chevron-down", "ChevronDown", __iconNode$F);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$E = [["path", { "d": "M15 6l-6 6l6 6", "key": "svg-0" }]];
    const IconChevronLeft = createReactComponent("outline", "chevron-left", "ChevronLeft", __iconNode$E);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$D = [["path", { "d": "M9 6l6 6l-6 6", "key": "svg-0" }]];
    const IconChevronRight = createReactComponent("outline", "chevron-right", "ChevronRight", __iconNode$D);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$C = [["path", { "d": "M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0", "key": "svg-0" }], ["path", { "d": "M12 9h.01", "key": "svg-1" }], ["path", { "d": "M11 12h1v4h1", "key": "svg-2" }]];
    const IconInfoCircle = createReactComponent("outline", "info-circle", "InfoCircle", __iconNode$C);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$B = [["path", { "d": "M7 4v16l13 -8l-13 -8", "key": "svg-0" }]];
    const IconPlayerPlay = createReactComponent("outline", "player-play", "PlayerPlay", __iconNode$B);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$A = [["path", { "d": "M18 6l-12 12", "key": "svg-0" }], ["path", { "d": "M6 6l12 12", "key": "svg-1" }]];
    const IconX = createReactComponent("outline", "x", "X", __iconNode$A);

    var placeholderSvg$1 = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"480\" height=\"640\" viewBox=\"0 0 480 640\">\n  <rect width=\"480\" height=\"640\" fill=\"#15191e\"/>\n  <g fill=\"none\" stroke=\"#56606d\" stroke-width=\"6\" stroke-linejoin=\"round\">\n    <rect x=\"162\" y=\"256\" width=\"156\" height=\"128\" rx=\"16\"/>\n    <path d=\"m164 361 45-49 29 32 20-21 59 51\"/>\n    <circle cx=\"275\" cy=\"291\" r=\"10\"/>\n  </g>\n</svg>\n";

    var english = {"common":{"close":"Close","saving":"Saving…","retrying":"Retrying…"},"viewer":{"title":"Image viewer","fallback":"Glide couldn’t open this image. Using Stash’s default image viewer.","fallbackList":"Some information about this image list is missing. Using Stash’s default image viewer.","fallbackPosition":"Glide couldn’t find this image’s position in the list. Using Stash’s default image viewer.","fallbackRandom":"Random sorting may change the image order. Using Stash’s default image viewer.","navigation":{"previous":"Previous image","next":"Next image","jump":"Jump to an image","go":"Go to image","position":"Browsing position","invalidPosition":"Enter a whole number from 1–{total}","listChanged":"The list has changed","wrapStart":"First image","wrapEnd":"Last image","empty":"No images match the current conditions"},"filmstrip":{"title":"Filmstrip","selectImage":"Select image {position}"},"toolbar":{"menu":"More options","showExtension":"Show extended toolbar"},"fullscreen":{"enter":"Fullscreen (F)","exit":"Exit fullscreen (F)","unavailable":"Fullscreen unavailable","permissionDenied":"This page doesn’t allow fullscreen.","unsupported":"Your browser doesn’t support fullscreen.","requestDenied":"Your browser blocked fullscreen. Please try again.","unknown":"Fullscreen is unavailable on this page."},"download":{"original":"Download original file","unavailable":"The original file is unavailable for download.","failed":"The download didn’t start. Please try again.","errorTitle":"Download unavailable"},"slideshow":{"play":"Play slideshow (Space)","stop":"Stop slideshow (Space)","settings":"Slideshow settings","interval":"Slide interval","editInterval":"Slide interval (1–60s)","subtractSecond":"Subtract one second","addSecond":"Add one second","loop":"Loop playback","shuffle":"Shuffle"},"zoom":{"title":"Zoom","in":"Zoom in 10%","out":"Zoom out 10%","reset":"Reset zoom","lock":"Lock zoom","unlock":"Zoom locked (click to unlock)","locked":"Zoom locked","unlocked":"Zoom unlocked"},"viewMode":{"title":"View mode","fitWindow":"Fit to window","fitWidth":"Fit to width","fitHeight":"Fit to height","originalSize":"Original size (100%)"},"rotation":{"title":"Rotation","none":"No rotation","left":"Rotate 90° left","right":"Rotate 90° right","halfTurn":"Rotate 180°"},"information":{"title":"Information","close":"Close panel","dragToClose":"Drag handle to close information","date":"Date","resolution":"Resolution","fileSize":"File size","code":"Code","photographer":"Photographer","performers":"Performers","galleries":"Galleries","studio":"Studio","tags":"Tags","description":"Description","links":"Links","readMore":"Read more","showLess":"Show less","loadFailed":"Information could not be loaded. Click to retry."},"rating":{"title":"Rating","unrated":"Unrated","edit":"Edit rating","rateStars":"Rate {stars} stars","invalid":"Enter a rating from {min} to {max} with up to two decimal places. Leave it blank to remove the rating.","recovering":"Refreshing rating…","saveFailed":"Rating could not be saved for {image}. The current rating from Stash is shown.","recoveryFailed":"Rating could not be saved or refreshed for {image}. Please try again later."},"oCount":{"expand":"More actions","collapse":"Collapse actions","decrement":"Subtract one","reset":"Reset to zero","recovering":"Refreshing O Count…","retry":"Refresh O Count","saveFailed":"O Count could not be saved for {image}. Check the refreshed count before trying again.","recoveryFailed":"O Count could not be saved for {image}. Select “Refresh O Count” and check the count before trying again."},"loading":{"data":"Loading image data…","image":"Loading image…","dataFailed":"Image data could not be loaded. Click to retry.","positionFailed":"Glide couldn’t find this image’s position in the list. Click to retry.","unavailable":"Image unavailable","thumbnailFailed":"Thumbnail loading failed. Click to retry.","originalFailed":"Original image loading failed. Click to retry.","mediaFailed":"Image loading failed. Click to retry.","noFile":"No file is available for this image"},"video":{"title":"Video","play":"Play video","loadFailed":"Video loading failed. Click to retry.","unsupported":"This video format is not supported."}}};

    var simplified = {"common":{"close":"关闭","saving":"正在保存…","retrying":"正在重试…"},"viewer":{"title":"图片浏览器","fallback":"Glide 暂时无法打开这张图片，已使用 Stash 默认图片浏览器。","fallbackList":"当前图片列表的信息不完整，已使用 Stash 默认图片浏览器。","fallbackPosition":"Glide 无法确定这张图片在列表中的位置，已使用 Stash 默认图片浏览器。","fallbackRandom":"当前随机排序可能导致图片顺序变化，已使用 Stash 默认图片浏览器。","navigation":{"previous":"上一张","next":"下一张","jump":"跳转到图片","go":"跳转至目标图片","position":"浏览序号","invalidPosition":"请输入 1–{total} 的整数","listChanged":"列表已变化","wrapStart":"已回到第一张","wrapEnd":"已回到最后一张","empty":"没有符合条件的图片"},"filmstrip":{"title":"缩略图条","selectImage":"选择第 {position} 张图片"},"toolbar":{"menu":"更多选项","showExtension":"显示扩展工具栏"},"fullscreen":{"enter":"全屏 (F)","exit":"退出全屏 (F)","unavailable":"全屏不可用","permissionDenied":"当前页面不允许全屏显示","unsupported":"当前浏览器不支持全屏显示","requestDenied":"浏览器阻止了全屏显示，请重试","unknown":"当前页面无法使用全屏"},"download":{"original":"下载原文件","unavailable":"没有可供下载的原文件","failed":"下载未能开始，请重试","errorTitle":"下载不可用"},"slideshow":{"play":"播放幻灯片 (Space)","stop":"停止幻灯片 (Space)","settings":"幻灯片设置","interval":"播放间隔","editInterval":"播放间隔 (1–60秒)","subtractSecond":"减少1秒","addSecond":"增加1秒","loop":"循环播放","shuffle":"随机播放"},"zoom":{"title":"缩放","in":"放大 10%","out":"缩小 10%","reset":"重置缩放倍率","lock":"锁定缩放比例","unlock":"已锁定缩放比例 (点击解锁)","locked":"已锁定缩放比例","unlocked":"已解锁缩放比例"},"viewMode":{"title":"浏览方式","fitWindow":"适应窗口","fitWidth":"适应宽度","fitHeight":"适应高度","originalSize":"原始大小 (100%)"},"rotation":{"title":"旋转","none":"不旋转","left":"逆时针旋转 90°","right":"顺时针旋转 90°","halfTurn":"旋转 180°"},"information":{"title":"信息","close":"关闭面板","dragToClose":"拖动手柄收起信息","date":"日期","resolution":"分辨率","fileSize":"文件大小","code":"作品代号","photographer":"摄影师","performers":"演员","galleries":"图库","studio":"工作室","tags":"标签","description":"简介","links":"链接","readMore":"展开全文","showLess":"收起","loadFailed":"信息加载失败，点击重试"},"rating":{"title":"评分","unrated":"未评分","edit":"编辑评分","rateStars":"评为 {stars} 星","invalid":"请输入 {min} 到 {max} 之间的评分，最多保留两位小数。留空即可清除评分。","recovering":"正在刷新评分…","saveFailed":"{image} 的评分保存失败，已显示 Stash 中的最新评分。","recoveryFailed":"{image} 的评分保存失败，也无法获取最新评分。请稍后重试。"},"oCount":{"expand":"展开辅助操作","collapse":"收起操作项","decrement":"减少 1","reset":"重置为 0","recovering":"正在刷新 O Count…","retry":"刷新计数","saveFailed":"{image} 的 O Count 保存失败，已刷新计数。请先核对，以免重复操作。","recoveryFailed":"{image} 的 O Count 保存失败。请点击“刷新计数”，核对后再继续。"},"loading":{"data":"正在加载图片数据…","image":"正在加载图片…","dataFailed":"图片数据加载失败，点击重试","positionFailed":"暂时无法确定这张图片在列表中的位置，请重试。","unavailable":"图片不可用","thumbnailFailed":"缩略图加载失败，点击重试","originalFailed":"原图加载失败，点击重试","mediaFailed":"图片加载失败，点击重试","noFile":"此图片没有可用文件"},"video":{"title":"视频","play":"播放视频","loadFailed":"视频加载失败，点击重试","unsupported":"暂不支持此视频格式"}}};

    var traditional = {"common":{"close":"關閉","saving":"正在儲存…","retrying":"正在重試…"},"viewer":{"title":"圖片瀏覽器","fallback":"Glide 暫時無法開啟這張圖片，已使用 Stash 預設圖片瀏覽器。","fallbackList":"目前的圖片清單資訊不完整，已使用 Stash 預設圖片瀏覽器。","fallbackPosition":"Glide 無法確定這張圖片在清單中的位置，已使用 Stash 預設圖片瀏覽器。","fallbackRandom":"目前的隨機排序可能使圖片順序改變，已使用 Stash 預設圖片瀏覽器。","navigation":{"previous":"上一張","next":"下一張","jump":"跳至圖片","go":"跳至目標圖片","position":"瀏覽序號","invalidPosition":"請輸入 1–{total} 的整數","listChanged":"清單已變更","wrapStart":"已回到第一張","wrapEnd":"已回到最後一張","empty":"沒有符合條件的圖片"},"filmstrip":{"title":"縮圖列","selectImage":"選擇第 {position} 張圖片"},"toolbar":{"menu":"更多選項","showExtension":"顯示擴充工具列"},"fullscreen":{"enter":"全螢幕 (F)","exit":"結束全螢幕 (F)","unavailable":"無法使用全螢幕","permissionDenied":"此頁面不允許全螢幕顯示","unsupported":"目前的瀏覽器不支援全螢幕顯示","requestDenied":"瀏覽器阻擋了全螢幕顯示，請再試一次","unknown":"目前頁面無法使用全螢幕"},"download":{"original":"下載原始檔案","unavailable":"沒有可供下載的原始檔案","failed":"無法開始下載，請再試一次","errorTitle":"無法下載"},"slideshow":{"play":"播放幻燈片 (Space)","stop":"停止幻燈片 (Space)","settings":"幻燈片設定","interval":"播放間隔","editInterval":"播放間隔 (1–60秒)","subtractSecond":"減少1秒","addSecond":"增加1秒","loop":"循環播放","shuffle":"隨機播放"},"zoom":{"title":"縮放","in":"放大 10%","out":"縮小 10%","reset":"重設縮放倍率","lock":"鎖定縮放比例","unlock":"已鎖定縮放比例 (點擊解鎖)","locked":"已鎖定縮放比例","unlocked":"已解除縮放鎖定"},"viewMode":{"title":"瀏覽方式","fitWindow":"適應視窗","fitWidth":"適應寬度","fitHeight":"適應高度","originalSize":"原始大小 (100%)"},"rotation":{"title":"旋轉","none":"不旋轉","left":"逆時針旋轉 90°","right":"順時針旋轉 90°","halfTurn":"旋轉 180°"},"information":{"title":"資訊","close":"關閉面板","dragToClose":"拖動手柄收起資訊","date":"日期","resolution":"解析度","fileSize":"檔案大小","code":"作品代號","photographer":"攝影師","performers":"演員","galleries":"圖庫","studio":"工作室","tags":"標籤","description":"簡介","links":"連結","readMore":"展開全文","showLess":"收合","loadFailed":"資訊載入失敗，點擊重試"},"rating":{"title":"評分","unrated":"未評分","edit":"編輯評分","rateStars":"評為 {stars} 星","invalid":"請輸入 {min} 到 {max} 之間的評分，最多兩位小數。留空即可清除評分。","recovering":"正在重新整理評分…","saveFailed":"{image} 的評分儲存失敗，已顯示 Stash 中的最新評分。","recoveryFailed":"{image} 的評分儲存失敗，也無法取得最新評分。請稍後再試。"},"oCount":{"expand":"展開輔助操作","collapse":"收合操作項","decrement":"減少 1","reset":"重設為 0","recovering":"正在重新整理 O Count…","retry":"重新整理計數","saveFailed":"{image} 的 O Count 儲存失敗，已重新整理計數。請先確認，以免重複操作。","recoveryFailed":"{image} 的 O Count 儲存失敗。請點選「重新整理計數」，確認後再繼續。"},"loading":{"data":"正在載入圖片資料…","image":"正在載入圖片…","dataFailed":"圖片資料載入失敗，點擊重試","positionFailed":"暫時無法確定這張圖片在清單中的位置，請重試。","unavailable":"圖片無法使用","thumbnailFailed":"縮圖載入失敗，點擊重試","originalFailed":"原圖載入失敗，點擊重試","mediaFailed":"圖片載入失敗，點擊重試","noFile":"此圖片沒有可用檔案"},"video":{"title":"影片","play":"播放影片","loadFailed":"影片載入失敗，點擊重試","unsupported":"暫不支援此影片格式"}}};

    function messagesFor(locale) {
        if (locale === "zh-CN")
            return simplified;
        if (locale === "zh-TW")
            return traditional;
        return english;
    }

    function createBrowserActionDialog(api) {
        const React = api.React;
        return function BrowserActionDialog({ session, error, locale, }) {
            const { common, viewer } = messagesFor(locale);
            const dialog = React.useRef(null);
            const titleId = React.useId();
            const dismiss = () => session.dispatch({ type: "dismiss-browser-error", source: "button" });
            React.useLayoutEffect(() => {
                const node = dialog.current;
                if (!node)
                    return;
                const previous = node.ownerDocument.activeElement;
                if (typeof node.showModal === "function")
                    node.showModal();
                else {
                    node.open = true;
                    node.querySelector("button")?.focus();
                }
                return () => {
                    if (node.open && typeof node.close === "function")
                        node.close();
                    if (session.getSnapshot().status === "open" &&
                        previous instanceof HTMLElement &&
                        previous.isConnected)
                        previous.focus({ preventScroll: true });
                };
            }, [session]);
            const description = {
                "fullscreen-permission": viewer.fullscreen.permissionDenied,
                "fullscreen-unsupported": viewer.fullscreen.unsupported,
                "fullscreen-denied": viewer.fullscreen.requestDenied,
                "fullscreen-unavailable": viewer.fullscreen.unknown,
                "download-unavailable": viewer.download.unavailable,
                "download-failed": viewer.download.failed,
            }[error];
            return (React.createElement("dialog", { className: "glide-browser-dialog", ref: dialog, "aria-labelledby": titleId, "data-glide-keyboard-owner": true, onCancel: (event) => {
                    event.preventDefault();
                    dismiss();
                }, onClose: dismiss },
                React.createElement("strong", { id: titleId }, error.startsWith("fullscreen-")
                    ? viewer.fullscreen.unavailable
                    : viewer.download.errorTitle),
                React.createElement("p", null, description),
                React.createElement("button", { type: "button", onClick: dismiss }, common.close)));
        };
    }

    var placeholderSvg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"42\" height=\"56\" viewBox=\"0 0 42 56\">\n  <rect width=\"42\" height=\"56\" fill=\"#1d2229\"/>\n  <g fill=\"none\" stroke=\"#87909c\" stroke-width=\"1.5\" stroke-linejoin=\"round\">\n    <rect x=\"11\" y=\"20\" width=\"20\" height=\"16\" rx=\"2.5\"/>\n    <path d=\"m12 32 6-7 5 5 2-2 5 5\"/>\n  </g>\n</svg>\n";

    const blockSize = 8;
    const blockOf = (position) => Math.floor((position - 1) / blockSize);
    const slotOf = (position) => (position - 1) % blockSize;
    const translateTrack = (x, y = 0) => `translate3d(${x.toFixed(6)}px, ${y.toFixed(6)}px, 0)`;
    const translate = (x, y = 0) => Math.abs(x) < 1e-7 && Math.abs(y) < 1e-7
        ? "none"
        : `translate(${x.toFixed(6)}px, ${y.toFixed(6)}px)`;
    /** Fixed blocks inherit expansion through tails, as in the motion prototype. */
    function createBrowserFilmstripDisplay() {
        let track = null;
        let spacing = null;
        let frame = null;
        let prepared = null;
        let anchor = 0;
        const blocks = new Map();
        let blockVersion = 0;
        let connectedVersion = -1;
        let metadata = new Map();
        const tiles = new Map();
        const groups = [];
        let cuts = [];
        let shaped = new Set();
        let presentation = [];
        let select = () => { };
        const written = new WeakMap();
        const write = (node, style) => {
            let cache = written.get(node);
            if (!cache) {
                cache = new Map();
                written.set(node, cache);
            }
            for (const [key, value] of Object.entries(style))
                if (cache.get(key) !== value) {
                    node.style.setProperty(key, value);
                    cache.set(key, value);
                }
        };
        const container = () => {
            if (!track)
                throw new Error("Filmstrip track is unavailable.");
            const node = track.ownerDocument.createElement("div");
            node.className = "glide-filmstrip-spacing";
            return node;
        };
        const move = (parent, node, next = null) => {
            if (node.parentElement === parent && node.nextElementSibling === next)
                return;
            const focus = node.ownerDocument.activeElement;
            if (node.isConnected &&
                parent.isConnected &&
                "moveBefore" in parent &&
                typeof parent.moveBefore === "function")
                parent.moveBefore(node, next);
            else
                parent.insertBefore(node, next);
            if (focus instanceof HTMLElement &&
                focus.isConnected &&
                node.contains(focus) &&
                focus !== node.ownerDocument.activeElement)
                focus.focus({ preventScroll: true });
        };
        const ensureBlock = (id) => {
            let block = blocks.get(id);
            if (block)
                return block;
            const node = container();
            node.dataset.block = String(id);
            const slots = [node];
            for (let i = 0; i < blockSize; i++) {
                const tail = container();
                slots[i]?.append(tail);
                slots.push(tail);
            }
            block = { node, slots };
            blocks.set(id, block);
            blockVersion++;
            return block;
        };
        const tail = (position) => ensureBlock(blockOf(position)).slots[slotOf(position) + 1];
        // Rebuild only when an animated shape crosses an eight-position block boundary.
        const connect = (keys) => {
            if (!track || !spacing)
                return;
            const next = [...new Set(keys.map(blockOf))].sort((a, b) => a - b);
            const changed = next.length !== cuts.length || next.some((id, i) => id !== cuts[i]);
            if (!changed && connectedVersion === blockVersion)
                return;
            if (changed) {
                for (const group of groups)
                    move(spacing, group);
                cuts = next;
            }
            while (groups.length <= cuts.length) {
                const group = container();
                spacing.append(group);
                groups.push(group);
            }
            for (const id of cuts)
                ensureBlock(id);
            const ordered = [...blocks].sort(([a], [b]) => a - b);
            for (let i = ordered.length - 1; i >= 0; i--) {
                const entry = ordered[i];
                if (!entry)
                    continue;
                const [id, block] = entry;
                const groupIndex = cuts.filter((cut) => cut < id).length;
                const parent = groups[groupIndex];
                if (!parent)
                    continue;
                const nextEntry = ordered[i + 1];
                const sibling = nextEntry &&
                    cuts.filter((cut) => cut < nextEntry[0]).length === groupIndex
                    ? nextEntry[1].node
                    : null;
                move(parent, block.node, sibling);
            }
            for (const [i, id] of cuts.entries()) {
                const parent = ensureBlock(id).slots[blockSize], group = groups[i + 1];
                if (parent && group)
                    move(parent, group);
            }
            connectedVersion = blockVersion;
        };
        const available = new Set();
        const release = (animation) => {
            animation.onfinish = null;
            animation.cancel();
            const effect = animation.effect;
            if (effect)
                effect.target = null;
            available.add(animation);
        };
        const start = (node, frames, timing, time) => {
            let animation = available.values().next().value;
            if (animation)
                available.delete(animation);
            try {
                if (animation) {
                    const effect = animation.effect;
                    effect.target = node;
                    effect.setKeyframes(frames);
                    effect.updateTiming(timing);
                    animation.play();
                }
                else
                    animation = node.animate(frames, timing);
                animation.startTime = time;
                return animation;
            }
            catch (error) {
                if (animation)
                    release(animation);
                throw error;
            }
        };
        let active = null;
        const shape = (pose, position) => pose.shapes.find((item) => item.position === position);
        const rootStyle = (pose) => ({
            transform: translateTrack((anchor - pose.position) *
                ((frame?.layout.height ?? 0) * 0.75 + (frame?.layout.gap ?? 0))),
        });
        const spacingStyle = (pose) => ({
            transform: translate((frame?.layout.center ?? 0) -
                ((frame?.layout.height ?? 0) * 0.75) / 2 -
                pose.shapes.reduce((sum, item) => sum + item.expansion, 0) / 2),
        });
        const tileStyles = (position, tile, pose) => {
            const layout = frame?.layout;
            if (!layout)
                return [];
            const value = shape(pose, position);
            const hidden = Math.max(0, tile.width - layout.height * 0.75 - (value?.expansion ?? 0));
            return [
                {
                    transform: translate((position - anchor) * (layout.height * 0.75 + layout.gap), -layout.lift * (value?.weight ?? 0)),
                    opacity: String(pose.muted ? 0.65 : 0.65 + 0.35 * (value?.weight ?? 0)),
                },
                { transform: translate(-hidden) },
                { transform: translate(hidden / 2) },
            ];
        };
        const paintTile = (position, tile, pose) => {
            const styles = tileStyles(position, tile, pose);
            for (const [i, node] of [tile.node, tile.crop, tile.image].entries())
                write(node, styles[i] ?? {});
        };
        const paint = (pose) => {
            if (!track || !spacing)
                return;
            write(track, rootStyle(pose));
            write(spacing, spacingStyle(pose));
            for (const position of new Set([
                ...shaped,
                ...pose.shapes.map((s) => s.position),
            ])) {
                const offset = tail(position);
                if (offset)
                    write(offset, {
                        transform: translate(shape(pose, position)?.expansion ?? 0),
                    });
                const tile = tiles.get(position);
                if (tile)
                    paintTile(position, tile, pose);
            }
            shaped = new Set(pose.shapes.map((s) => s.position));
        };
        const addEffect = (node, styles, offsets) => {
            const state = active;
            if (!state || state.effects.has(node))
                return;
            const first = styles[0];
            if (!first)
                return;
            write(node, first);
            if (styles.every((style) => Object.keys(first).every((key) => style[key] === first[key])))
                return;
            const frames = styles.map((style, i) => ({ ...style, offset: offsets[i] }));
            state.effects.set(node, start(node, frames, {
                duration: state.plan.duration,
                easing: state.plan.easing,
                fill: "both",
            }, state.time));
        };
        const animateTile = (position, tile) => {
            if (!active || !active.keys.includes(position))
                return;
            const frames = active.plan.frames;
            const values = frames.map((f) => tileStyles(position, tile, f.pose));
            for (const [i, node] of [tile.node, tile.crop, tile.image].entries())
                addEffect(node, values.map((styles) => styles[i] ?? {}), frames.map((f) => f.offset));
        };
        const prepare = () => {
            if (!frame || !track || prepared === frame.layout)
                return;
            const layout = frame.layout;
            if (!prepared || (!active && Math.abs(frame.pose.position - anchor) > 1024))
                anchor = Math.floor(frame.pose.position / 256) * 256;
            prepared = layout;
            metadata = new Map(layout.items.map((item) => [item.position, item]));
            const retained = new Set(layout.items.map((item) => blockOf(item.position)));
            const keys = active?.keys ?? frame.pose.shapes.map((s) => s.position);
            for (const key of keys)
                retained.add(blockOf(key));
            for (const id of retained)
                ensureBlock(id);
            // Unhook inherited groups before retiring a block that previously owned one.
            if (spacing)
                for (const group of groups)
                    if (group.parentElement &&
                        group.parentElement !== spacing &&
                        ![...retained].some((id) => blocks.get(id)?.node.contains(group)))
                        move(spacing, group);
            for (const [id, block] of blocks)
                if (!retained.has(id)) {
                    block.node.remove();
                    blocks.delete(id);
                    blockVersion++;
                }
            connect(keys);
            for (const item of layout.items) {
                const tile = tiles.get(item.position);
                if (!tile)
                    continue;
                tile.width = item.fullWidth;
                write(tile.node, { width: `${tile.width}px` });
                if (!active?.keys.includes(item.position))
                    paintTile(item.position, tile, frame.pose);
            }
        };
        const updateTiles = () => {
            if (!track || !frame)
                return;
            const wanted = new Set(presentation.map((item) => item.position));
            for (const [position, tile] of tiles)
                if (!wanted.has(position)) {
                    for (const node of [tile.node, tile.crop, tile.image]) {
                        const effect = active?.effects.get(node);
                        if (effect) {
                            release(effect);
                            active?.effects.delete(node);
                        }
                    }
                    tile.node.remove();
                    tiles.delete(position);
                }
            for (const item of presentation) {
                const geometry = metadata.get(item.position);
                if (!geometry)
                    continue;
                let tile = tiles.get(item.position);
                if (!tile) {
                    const node = track.ownerDocument.createElement("button");
                    node.type = "button";
                    node.className = "glide-filmstrip-item";
                    node.dataset.position = String(item.position);
                    const crop = track.ownerDocument.createElement("div");
                    crop.className = "glide-filmstrip-window";
                    const image = track.ownerDocument.createElement("img");
                    image.alt = "";
                    image.draggable = false;
                    image.decoding = "async";
                    crop.append(image);
                    node.append(crop);
                    node.addEventListener("click", () => select(item.position));
                    tile = { node, crop, image, width: geometry.fullWidth };
                    tiles.set(item.position, tile);
                    const parent = ensureBlock(blockOf(item.position)).slots[slotOf(item.position)];
                    if (parent)
                        move(parent, node, parent.firstElementChild);
                    write(node, { width: `${tile.width}px` });
                    paintTile(item.position, tile, frame.pose);
                    try {
                        animateTile(item.position, tile);
                    }
                    catch {
                        active?.fail();
                    }
                }
                const previous = tile.presentation;
                if (previous?.label !== item.label)
                    tile.node.setAttribute("aria-label", item.label);
                if (previous?.title !== item.title)
                    tile.node.title = item.title;
                if (previous?.selected !== item.selected) {
                    if (item.selected)
                        tile.node.setAttribute("aria-current", "true");
                    else
                        tile.node.removeAttribute("aria-current");
                }
                if (previous?.url !== item.url)
                    tile.image.src = item.url;
                if (previous?.placeholder !== item.placeholder)
                    tile.image.classList.toggle("glide-filmstrip-placeholder", !!item.placeholder);
                tile.presentation = item;
            }
        };
        const display = {
            render(next) {
                // Keep the last bounded window for the shell's hide/close transition.
                // Unmount releases it; showing the strip supplies a fresh layout.
                if (!next.layout.items.length) {
                    active?.cancel();
                    return;
                }
                frame = next;
                prepare();
                if (!active) {
                    connect(next.pose.shapes.map((s) => s.position));
                    paint(next.pose);
                }
            },
            animate(plan, finish) {
                if (!track || !spacing || !frame)
                    throw new Error("Filmstrip track is unavailable.");
                if (plan.easing.startsWith("linear(") &&
                    !track.ownerDocument.defaultView?.CSS?.supports("animation-timing-function", plan.easing))
                    throw new Error("Linear easing is unavailable.");
                active?.cancel();
                const keys = [
                    ...new Set(plan.frames.flatMap((f) => f.pose.shapes.map((s) => s.position))),
                ].sort((a, b) => a - b);
                connect(keys);
                const state = {
                    plan,
                    keys,
                    effects: new Map(),
                    time: track.ownerDocument.timeline?.currentTime ?? null,
                    cancel() {
                        for (const effect of state.effects.values())
                            release(effect);
                        state.effects.clear();
                        if (active === state)
                            active = null;
                    },
                    fail() {
                        const elapsed = currentTime();
                        state.cancel();
                        state.recover?.(elapsed);
                    },
                };
                const currentTime = () => {
                    const value = state.effects.values().next().value?.currentTime;
                    return typeof value === "number" ? value : 0;
                };
                active = state;
                try {
                    const poses = plan.frames.map((f) => f.pose), offsets = plan.frames.map((f) => f.offset);
                    addEffect(track, poses.map(rootStyle), offsets);
                    addEffect(spacing, poses.map(spacingStyle), offsets);
                    for (const position of new Set([...shaped, ...keys])) {
                        const offset = tail(position);
                        if (offset)
                            addEffect(offset, poses.map((pose) => ({
                                transform: translate(shape(pose, position)?.expansion ?? 0),
                            })), offsets);
                        const tile = tiles.get(position);
                        if (tile) {
                            if (keys.includes(position))
                                animateTile(position, tile);
                            else
                                paintTile(position, tile, poses[0] ?? frame.pose);
                        }
                    }
                    shaped = new Set(keys);
                    const clock = state.effects.values().next().value;
                    if (!clock)
                        throw new Error("Filmstrip trajectory has no changing properties.");
                    clock.onfinish = () => {
                        if (active === state)
                            finish();
                    };
                }
                catch (error) {
                    state.cancel();
                    throw error;
                }
                return {
                    currentTime,
                    cancel: state.cancel,
                    onFailure(recover) {
                        state.recover = recover;
                    },
                };
            },
        };
        return {
            display,
            track(node) {
                if (track === node)
                    return;
                active?.cancel();
                track?.replaceChildren();
                blocks.clear();
                blockVersion++;
                connectedVersion = -1;
                metadata.clear();
                tiles.clear();
                groups.length = 0;
                cuts = [];
                shaped.clear();
                prepared = null;
                track = node;
                spacing = node ? container() : null;
                if (node && spacing) {
                    node.append(spacing);
                    prepare();
                    updateTiles();
                    if (frame)
                        paint(frame.pose);
                }
            },
            update(items, onSelect) {
                presentation = items;
                select = onSelect;
                updateTiles();
            },
        };
    }

    /** Thumbnail buttons belong to this wheel surface, unlike unrelated controls. */
    function bindFilmstripInput(node, session) {
        const window = node.ownerDocument.defaultView;
        // Gecko derives legacy wheel deltas from pixels; they do not identify notches.
        const useLegacyWheelDelta = !/Firefox\//.test(window?.navigator.userAgent ?? "");
        let active = null;
        let suppressClick = false;
        const down = (event) => {
            if (event.defaultPrevented || event.pointerType !== "touch")
                return;
            const result = session.handleFilmstripInput({
                type: "pointerdown",
                pointerId: event.pointerId,
                pointerType: "touch",
                x: event.clientX,
                y: event.clientY,
            });
            if (result !== "accepted")
                return;
            suppressClick = false;
            active = { id: event.pointerId, x: event.clientX, y: event.clientY };
            event.preventDefault();
            event.stopPropagation();
            if (event.isTrusted && node.setPointerCapture) {
                try {
                    node.setPointerCapture(event.pointerId);
                }
                catch {
                    /* Window listeners retain the accepted pointer. */
                }
            }
        };
        const update = (event) => {
            if (!active || active.id !== event.pointerId)
                return;
            if (Math.hypot(event.clientX - active.x, event.clientY - active.y) >= 8)
                suppressClick = true;
            session.handleFilmstripInput({
                type: event.type === "pointerup" ? "pointerup" : "pointermove",
                pointerId: event.pointerId,
                pointerType: "touch",
                x: event.clientX,
                y: event.clientY,
            });
            if (event.type === "pointerup")
                active = null;
            event.preventDefault();
            event.stopPropagation();
        };
        const cancel = (event) => {
            if (!active || active.id !== event.pointerId)
                return;
            active = null;
            suppressClick = true;
            session.handleFilmstripInput({
                type: event.type === "pointercancel" ? "pointercancel" : "lostpointercapture",
                pointerId: event.pointerId,
            });
        };
        const click = (event) => {
            if (!suppressClick || event.detail === 0)
                return;
            suppressClick = false;
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        const wheel = (event) => {
            if (event.defaultPrevented)
                return;
            session.handleFilmstripInput({
                type: "wheel",
                deltaX: event.deltaX,
                deltaY: event.deltaY,
                deltaMode: event.deltaMode,
                wheelDeltaX: useLegacyWheelDelta ? event.wheelDeltaX : undefined,
                wheelDeltaY: useLegacyWheelDelta ? event.wheelDeltaY : undefined,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
            });
            event.preventDefault();
            event.stopPropagation();
        };
        node.addEventListener("wheel", wheel, { passive: false });
        node.addEventListener("pointerdown", down);
        node.addEventListener("lostpointercapture", cancel);
        node.addEventListener("click", click, true);
        window?.addEventListener("pointermove", update, { passive: false });
        window?.addEventListener("pointerup", update, { passive: false });
        window?.addEventListener("pointercancel", cancel);
        return () => {
            node.removeEventListener("wheel", wheel);
            node.removeEventListener("pointerdown", down);
            node.removeEventListener("lostpointercapture", cancel);
            node.removeEventListener("click", click, true);
            window?.removeEventListener("pointermove", update);
            window?.removeEventListener("pointerup", update);
            window?.removeEventListener("pointercancel", cancel);
            if (active) {
                const id = active.id;
                active = null;
                session.handleFilmstripInput({ type: "interrupt" });
                if (node.hasPointerCapture?.(id))
                    node.releasePointerCapture(id);
            }
        };
    }

    // The selected image can change during a read. Search all pages already
    // received for the current ID, without restarting the request budget.
    async function locateImage(boundary, variables, estimate, currentId, signal) {
        const size = Math.min(variables.filter.per_page, 1000);
        const expected = Math.floor((estimate - 1) / size) + 1;
        const positions = new Map();
        let total = Infinity;
        for (const page of [expected, expected - 1, expected + 1]) {
            const start = (page - 1) * size;
            if (page < 1 || start >= total)
                continue;
            const result = await boundary.page({
                ...variables,
                filter: { ...variables.filter, page, per_page: size },
            }, signal);
            if (signal.aborted)
                return null;
            total = result.totalCount;
            if (!Number.isSafeInteger(total) ||
                total < 0 ||
                result.images.length > size)
                return null;
            for (const [i, image] of result.images.entries()) {
                if (positions.has(image.id))
                    return null;
                positions.set(image.id, start + i + 1);
            }
            const id = currentId();
            const position = id && positions.get(id);
            if (position && position <= total)
                return { position, total, id };
        }
        return null;
    }

    function browsingWindow(position, total, radius) {
        if (total < 1 || position < 1 || position > total)
            return [];
        const positions = new Set([position]);
        for (let distance = 1; distance <= radius && positions.size < total; distance++) {
            positions.add(((position - 1 + distance) % total) + 1);
            positions.add(((((position - 1 - distance) % total) + total) % total) + 1);
        }
        return [...positions];
    }

    function positionBlocked(snapshot) {
        return (snapshot.positionCheck === "failed" || snapshot.positionCheck === "retrying");
    }
    function readonlyCopy(value) {
        const copy = JSON.parse(JSON.stringify(value));
        function freeze(item) {
            if (item && typeof item === "object") {
                for (const child of Object.values(item))
                    freeze(child);
                Object.freeze(item);
            }
        }
        freeze(copy);
        return copy;
    }
    function createBrowsingSet(entry, imageId, boundary, prefetch = false, writes) {
        const index = entry.images.findIndex((image) => image.id === imageId);
        const { page, per_page: perPage, sort } = entry.variables.filter;
        const offset = entry.imageOffset ?? 0;
        const targetPosition = entry.targetPosition;
        let position = targetPosition ?? (page - 1) * perPage + offset + index + 1;
        const explicitTarget = targetPosition !== undefined;
        let initialGalleryPage = explicitTarget &&
            !!entry.source?.galleryId &&
            entry.intent !== "image" &&
            entry.intent !== "image-preview" &&
            entry.intent !== "image-wall";
        if ((entry.verifyPosition && !boundary) ||
            (!explicitTarget && (index < 0 || !imageId)) ||
            (explicitTarget && (!boundary || position < 1)) ||
            !entry.listId ||
            !Number.isSafeInteger(entry.generation) ||
            !Number.isSafeInteger(page) ||
            page < 1 ||
            !Number.isSafeInteger(perPage) ||
            perPage < 1 ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            (entry.totalCount !== null &&
                (!Number.isSafeInteger(entry.totalCount) || entry.totalCount < 0)) ||
            !Number.isSafeInteger(position) ||
            (entry.totalCount !== null &&
                position > entry.totalCount &&
                entry.totalCount !== 0) ||
            entry.images.length + offset > perPage ||
            (!explicitTarget &&
                entry.images.filter((candidate) => candidate.id === imageId).length !==
                    1) ||
            sort === "random" ||
            sort === "random_-1")
            return null;
        const targetIndex = explicitTarget
            ? position - (page - 1) * perPage - offset - 1
            : index;
        const start = Math.max(0, Math.min(targetIndex - 500, entry.images.length - 1000));
        let context = readonlyCopy({
            ...entry,
            images: [],
            imageOffset: offset + start,
        });
        const records = new Map();
        const retained = writes?.retain();
        for (let at = start; at < Math.min(start + 1000, entry.images.length); at++) {
            const image = entry.images[at];
            if (image)
                records.set((page - 1) * perPage + offset + at + 1, {
                    image: readonlyCopy(image),
                    status: "ready",
                    version: 0,
                });
        }
        const listeners = new Set();
        const requests = new Map();
        let metadataRequired = false;
        let visiblePositions = [];
        let disposed = false;
        let stopped = false;
        let sequence = 0;
        let selection = 0;
        let selectionKind = explicitTarget ? "jump" : "step";
        let acceptedTotal = 0;
        let locationRequest;
        let locationTimer;
        // Beyond the initial page there is no local ID to look up. Apply these
        // steps to the last identifiable selection once its position is known.
        let pendingSteps;
        let refreshRequest;
        let refreshRead;
        let refreshTimer;
        let refreshKey;
        let refreshEntry;
        let noticeTimer;
        let awaitingInitialPage = initialGalleryPage || (explicitTarget && !records.get(position)?.image);
        let snapshot = Object.freeze({
            collectionVersion: 1,
            refreshing: false,
            refreshFailed: false,
            initialLoadFailed: false,
            positionCheck: entry.verifyPosition ? "pending" : null,
            entry: context,
            image: records.get(position)?.image ?? null,
            dataStatus: records.get(position)?.image ? "ready" : "loading",
            metadataStatus: "ready",
            dataRetrying: false,
            positionValid: true,
            notice: null,
            position,
            totalCount: entry.totalCount ?? position,
            totalCountKnown: entry.totalCount !== null,
            resources: counts(),
        });
        function counts() {
            const started = [...requests.values()].filter((request) => request.started);
            const running = started.reduce((count, request) => count + 1 + Number(!!request.previewPending), 0);
            return Object.freeze({
                cachedRecords: records.size,
                dataRequests: running +
                    Number(!!locationRequest) +
                    Number(!!refreshRequest && !refreshRequest.signal.aborted),
                queuedDataRequests: requests.size - started.length,
                metadataVersions: writes?.versionCount() ?? 0,
            });
        }
        function trim() {
            const protectedPositions = new Set(browsingWindow(position, snapshot.totalCount, 25));
            while (records.size > 1000) {
                const victim = [...records.keys()].find((at) => !protectedPositions.has(at));
                if (victim === undefined)
                    break;
                records.delete(victim);
            }
        }
        function dataStatus() {
            if (snapshot.refreshFailed)
                return "failed";
            if (snapshot.refreshing)
                return "loading";
            if (snapshot.totalCountKnown && snapshot.totalCount === 0)
                return "empty";
            const record = records.get(position);
            if (record?.status === "failed" || record?.status === "unavailable")
                return record.status;
            if (initialGalleryPage)
                return "loading";
            return !record?.image || (boundary && !complete(record.image))
                ? "loading"
                : "ready";
        }
        function complete(image) {
            return (!!image &&
                "thumbnail" in image.paths &&
                (!boundary?.mediaFields ||
                    ("image" in image.paths && Array.isArray(image.visual_files))));
        }
        function hasMetadata(image) {
            return [
                "title",
                "code",
                "date",
                "photographer",
                "details",
                "urls",
                "rating100",
                "o_counter",
                "visual_files",
                "performers",
                "galleries",
                "studio",
                "tags",
            ].every((key) => key in image);
        }
        function metadataStatus() {
            if (snapshot.refreshing)
                return snapshot.refreshFailed ? "failed" : "loading";
            if (snapshot.totalCount === 0)
                return "empty";
            const record = records.get(position);
            if (record?.status === "unavailable")
                return "unavailable";
            if (record?.metadataFailed || record?.status === "failed")
                return "failed";
            return !metadataRequired ||
                !boundary ||
                (record?.image && hasMetadata(record.image))
                ? "ready"
                : "loading";
        }
        function publish() {
            trim();
            const status = dataStatus();
            if (status === "ready" || status === "empty")
                awaitingInitialPage = false;
            retained?.update([...records.values()].flatMap((record) => record.image ? [record.image.id] : []));
            snapshot = Object.freeze({
                ...snapshot,
                position,
                positionValid: snapshot.totalCountKnown &&
                    snapshot.totalCount > 0 &&
                    position <= snapshot.totalCount,
                dataStatus: status,
                initialLoadFailed: awaitingInitialPage && status === "failed",
                metadataStatus: metadataStatus(),
                dataRetrying: !stopped && records.get(position)?.status === "retrying",
                entry: Object.freeze({
                    ...context,
                    images: Object.freeze([...records.values()].flatMap((record) => record.image ? [record.image] : [])),
                }),
                resources: counts(),
            });
            for (const listener of listeners)
                listener();
        }
        function notify(notice) {
            if (noticeTimer !== undefined)
                clearTimeout(noticeTimer);
            noticeTimer = undefined;
            snapshot = Object.freeze({ ...snapshot, notice });
            if (notice)
                noticeTimer = setTimeout(() => {
                    noticeTimer = undefined;
                    snapshot = Object.freeze({ ...snapshot, notice: null });
                    publish();
                }, 1500);
        }
        function cancel(key, request) {
            requests.delete(key);
            if (request.timer !== undefined)
                clearTimeout(request.timer);
            request.abort.abort();
            request.read?.release();
        }
        function cancelOutsideRange() {
            const required = [
                ...visiblePositions,
                ...(prefetch
                    ? browsingWindow(position, snapshot.totalCount, 25)
                    : [position]),
            ];
            for (const [key, request] of requests) {
                const outsideWindow = !visiblePositions.some((at) => at >= request.first && at <= request.last) &&
                    (prefetch
                        ? !required.some((at) => at >= request.first && at <= request.last)
                        : request.last < position - 25 || request.first > position + 25);
                const queuedForAnotherPosition = !prefetch &&
                    !request.started &&
                    (position < request.first || position > request.last);
                if (outsideWindow || queuedForAnotherPosition)
                    cancel(key, request);
            }
        }
        function markFailed(request) {
            const at = request.imageId
                ? request.requestedAt
                : position >= request.first && position <= request.last
                    ? position
                    : request.requestedAt;
            const record = records.get(at);
            if (record?.image && complete(record.image))
                records.set(at, { ...record, metadataFailed: true });
            if (initialGalleryPage || !record?.image || !complete(record.image))
                records.set(at, {
                    image: record?.image ?? null,
                    status: "failed",
                    version: record?.version ?? 0,
                });
        }
        function merge(at, value, order, read, synchronized) {
            const previous = records.get(at);
            if (previous?.image && previous.image.id !== value.id)
                return;
            const update = readonlyCopy(read && writes ? writes.filterRead(value, read) : value);
            const accepted = {};
            const merged = { ...previous?.image };
            const versions = { ...previous?.fieldVersions };
            for (const [field, incoming] of Object.entries(update)) {
                if (field === "paths") {
                    const paths = { ...previous?.image?.paths };
                    for (const [name, path] of Object.entries(update.paths)) {
                        const key = `paths.${name}`;
                        if ((versions[key] ?? 0) <= order) {
                            Object.assign(paths, { [name]: path });
                            versions[key] = order;
                        }
                    }
                    merged.paths = Object.freeze(paths);
                }
                else if ((versions[field] ?? 0) <= order) {
                    merged[field] = incoming;
                    versions[field] = order;
                    if (field === "rating100" || field === "o_counter")
                        Object.assign(accepted, { [field]: incoming });
                }
            }
            records.set(at, {
                // Incoming fields and retained descendants are already immutable.
                image: Object.freeze(merged),
                status: previous?.status === "unavailable" ? "unavailable" : "ready",
                version: Math.max(previous?.version ?? 0, order),
                fieldVersions: versions,
            });
            if (read && Object.keys(accepted).length) {
                const fields = { id: value.id, ...accepted };
                if (synchronized)
                    synchronized.push(fields);
                else
                    writes?.synchronizeReads([fields]);
            }
        }
        function ensureAt(at) {
            if (stopped ||
                disposed ||
                snapshot.totalCount === 0 ||
                at > snapshot.totalCount)
                return;
            const record = records.get(at);
            if (record?.status === "failed" || record?.status === "unavailable")
                return;
            const existing = record?.image;
            // Provisional offsets must not be mixed with authoritative page reads.
            if (snapshot.positionCheck && (!existing || at !== position))
                return;
            const initialPage = initialGalleryPage && at === targetPosition;
            if (!initialPage &&
                existing &&
                (complete(existing) || !boundary) &&
                (at !== position ||
                    !metadataRequired ||
                    !boundary ||
                    hasMetadata(existing) ||
                    record?.metadataFailed))
                return;
            if (!boundary) {
                records.set(at, { image: null, status: "failed", version: 0 });
                return;
            }
            const requestedPage = Math.floor((at - 1) / 50) + 1;
            const fetchImage = initialPage ? undefined : existing;
            const key = fetchImage ? `image:${fetchImage.id}` : `page:${requestedPage}`;
            const pending = requests.get(key);
            if (pending) {
                if (at === position)
                    pending.selection = selection;
                return;
            }
            requests.set(key, {
                abort: new AbortController(),
                first: fetchImage ? at : (requestedPage - 1) * 50 + 1,
                last: fetchImage ? at : requestedPage * 50,
                requestedAt: at,
                page: requestedPage,
                imageId: fetchImage?.id,
                selection,
                started: false,
            });
        }
        function ensure() {
            if (snapshot.refreshing)
                return;
            const required = prefetch && boundary
                ? browsingWindow(position, snapshot.totalCount, 25)
                : [position];
            for (const at of new Set([...required, ...visiblePositions]))
                ensureAt(at);
            pump();
            publish();
        }
        function pump() {
            if (stopped || disposed)
                return;
            while (counts().dataRequests < 2) {
                const next = [...requests]
                    .filter(([, request]) => !request.started)
                    .sort(([, a], [, b]) => {
                    const distance = (request) => {
                        const direct = Math.max(request.first - position, position - request.last, 0);
                        return prefetch
                            ? Math.min(direct, Math.abs(position + snapshot.totalCount - request.last), Math.abs(request.first + snapshot.totalCount - position))
                            : direct;
                    };
                    return distance(a) - distance(b);
                })[0];
                if (!next)
                    return;
                if (counts().dataRequests + (needsPreview(next[1]) ? 2 : 1) > 2)
                    return;
                next[1].started = true;
                void run(next[0], next[1]);
            }
        }
        function needsPreview(request) {
            return (initialGalleryPage &&
                request.requestedAt === targetPosition &&
                !!context.source?.galleryId &&
                !!boundary?.galleryImage &&
                !records.get(request.requestedAt)?.image);
        }
        function acceptTotal(count, order, request) {
            if (order <= acceptedTotal)
                return false;
            acceptedTotal = order;
            snapshot = Object.freeze({
                ...snapshot,
                totalCount: count,
                totalCountKnown: true,
            });
            if (position > count) {
                notify("list-changed");
                if (request.selection === selection &&
                    selectionKind === "jump" &&
                    count > 0)
                    position = count;
            }
            if (count === 0) {
                if (explicitTarget)
                    position = 0;
                records.clear();
                for (const [key, other] of requests)
                    if (other !== request)
                        cancel(key, other);
            }
            return true;
        }
        async function run(key, request) {
            if (!boundary)
                return;
            const order = ++sequence;
            request.read = writes?.beginRead();
            const valid = () => !disposed &&
                !stopped &&
                !request.abort.signal.aborted &&
                requests.get(key) === request;
            request.timer = setTimeout(() => {
                if (!valid())
                    return;
                markFailed(request);
                cancel(key, request);
                pump();
                publish();
            }, 30_000);
            let followup = false;
            try {
                if (request.imageId) {
                    const response = await boundary.image(request.imageId, request.abort.signal);
                    if (!valid())
                        return;
                    if (response &&
                        (response.id !== request.imageId || !complete(response)))
                        throw new Error("The image response is incomplete or has an unexpected ID.");
                    for (const [at, record] of records) {
                        if (record.image?.id !== request.imageId)
                            continue;
                        if (response) {
                            merge(at, response, order, request.read);
                            if (metadataRequired && !hasMetadata(response)) {
                                const accepted = records.get(at);
                                if (accepted)
                                    records.set(at, { ...accepted, metadataFailed: true });
                            }
                        }
                        else
                            records.set(at, {
                                ...record,
                                status: "unavailable",
                                version: order,
                            });
                    }
                }
                else {
                    if (needsPreview(request) &&
                        context.source?.galleryId &&
                        boundary.galleryImage) {
                        request.previewPending = true;
                        void boundary
                            .galleryImage(context.source.galleryId, request.requestedAt - 1, request.abort.signal)
                            .then((image) => {
                            if (!valid() ||
                                !initialGalleryPage ||
                                !image ||
                                records.get(request.requestedAt)?.image)
                                return;
                            merge(request.requestedAt, image, order, request.read);
                            snapshot = Object.freeze({
                                ...snapshot,
                                image: records.get(position)?.image ?? null,
                            });
                            publish();
                        })
                            .catch(() => {
                            /* The effective page remains authoritative when preview lookup fails. */
                        })
                            .finally(() => {
                            request.previewPending = false;
                            if (valid()) {
                                pump();
                                publish();
                            }
                        });
                    }
                    const response = await boundary.page({
                        ...context.variables,
                        filter: {
                            ...context.variables.filter,
                            page: request.page,
                            per_page: 50,
                        },
                    }, request.abort.signal);
                    if (!valid())
                        return;
                    if (!Number.isSafeInteger(response.totalCount) ||
                        response.totalCount < 0 ||
                        response.images.length > 50)
                        throw new Error("The image page response is invalid.");
                    const synchronized = [];
                    if (initialGalleryPage && request.requestedAt === targetPosition) {
                        for (let at = request.first; at <= request.last; at++)
                            records.delete(at);
                        initialGalleryPage = false;
                    }
                    response.images.forEach((value, index) => {
                        const at = (request.page - 1) * 50 + index + 1;
                        if (at <= response.totalCount)
                            merge(at, value, order, request.read, synchronized);
                    });
                    writes?.synchronizeReads(synchronized);
                    const previousPosition = position;
                    acceptTotal(response.totalCount, order, request);
                    followup =
                        position !== previousPosition && !records.get(position)?.image;
                    if (position >= request.first &&
                        position <= request.last &&
                        position <= snapshot.totalCount) {
                        if (!records.get(position)?.image)
                            markFailed(request);
                        else if (!complete(records.get(position)?.image) ||
                            (metadataRequired &&
                                !hasMetadata(records.get(position)?.image)))
                            followup = true;
                    }
                }
                snapshot = Object.freeze({
                    ...snapshot,
                    image: snapshot.totalCount === 0
                        ? null
                        : (records.get(position)?.image ??
                            (position > snapshot.totalCount ? snapshot.image : null)),
                });
            }
            catch {
                if (valid())
                    markFailed(request);
            }
            finally {
                if (requests.get(key) === request) {
                    if (request.previewPending)
                        request.abort.abort();
                    if (request.timer !== undefined)
                        clearTimeout(request.timer);
                    requests.delete(key);
                    cancelOutsideRange();
                    if (followup)
                        ensureAt(position);
                    if (prefetch) {
                        for (const at of browsingWindow(position, snapshot.totalCount, 25))
                            if (records.get(at)?.image)
                                ensureAt(at);
                    }
                    pump();
                    publish();
                }
                request.read?.release();
            }
        }
        function cancelLocation() {
            locationRequest?.abort();
            locationRequest = undefined;
            pendingSteps = undefined;
            clearTimeout(locationTimer);
        }
        function checkPosition() {
            if (!boundary || stopped || disposed || locationRequest)
                return;
            const abort = new AbortController();
            locationRequest = abort;
            const fail = () => {
                if (abort.signal.aborted)
                    return;
                position = pendingSteps?.from ?? position;
                cancelLocation();
                snapshot = Object.freeze({
                    ...snapshot,
                    image: records.get(position)?.image ?? null,
                    positionCheck: "failed",
                });
                pump();
                publish();
            };
            locationTimer = setTimeout(fail, 30_000);
            void locateImage(boundary, context.variables, position, () => records.get(pendingSteps?.from ?? position)?.image?.id, abort.signal).then((result) => {
                if (abort.signal.aborted)
                    return;
                const selected = records.get(pendingSteps?.from ?? position);
                if (!result || !selected || selected.image?.id !== result.id) {
                    fail();
                    return;
                }
                const delta = pendingSteps?.delta ?? 0;
                cancelLocation();
                // Only the selected ID is confirmed. Let normal reads repopulate
                // its neighbors without resetting the current media or view.
                records.clear();
                position =
                    ((((result.position - 1 + delta) % result.total) + result.total) %
                        result.total) +
                        1;
                records.set(result.position, selected);
                snapshot = Object.freeze({
                    ...snapshot,
                    image: records.get(position)?.image ?? null,
                    positionCheck: null,
                    totalCount: result.total,
                });
                cancelOutsideRange();
                ensure();
            }, fail);
        }
        publish();
        function stop() {
            if (stopped)
                return;
            stopped = true;
            cancelLocation();
            refreshRequest?.abort();
            refreshRead?.release();
            clearTimeout(refreshTimer);
            clearTimeout(noticeTimer);
            for (const [key, request] of requests)
                cancel(key, request);
            publish();
        }
        return {
            refresh(next, key, retry = false) {
                if (disposed || stopped || !boundary || next.listId !== context.listId)
                    return "invalid";
                if (!retry && key === refreshKey)
                    return "ignored";
                refreshKey = key;
                cancelLocation();
                refreshEntry = readonlyCopy({ ...next, images: [] });
                refreshRequest?.abort();
                refreshRead?.release();
                clearTimeout(refreshTimer);
                for (const [requestKey, request] of requests)
                    cancel(requestKey, request);
                records.clear();
                initialGalleryPage = false;
                const abort = new AbortController();
                refreshRequest = abort;
                const version = snapshot.collectionVersion + 1;
                context = readonlyCopy({ ...next, images: [], imageOffset: 0 });
                snapshot = Object.freeze({
                    ...snapshot,
                    collectionVersion: version,
                    positionCheck: null,
                    refreshing: true,
                    refreshFailed: false,
                });
                publish();
                const read = writes?.beginRead();
                refreshRead = read;
                const valid = () => !disposed &&
                    !stopped &&
                    !abort.signal.aborted &&
                    refreshRequest === abort;
                const fail = () => {
                    if (!valid())
                        return;
                    abort.abort();
                    clearTimeout(refreshTimer);
                    read?.release();
                    records.clear();
                    snapshot = Object.freeze({ ...snapshot, refreshFailed: true });
                    publish();
                };
                refreshTimer = setTimeout(fail, 30_000);
                void (async () => {
                    try {
                        let target = Math.max(1, position);
                        let page = Math.floor((target - 1) / 50) + 1;
                        let response;
                        // Each follow-up moves to a strictly lower page, bounded by the timeout.
                        for (;;) {
                            response = await boundary.page({
                                ...context.variables,
                                filter: { ...context.variables.filter, page, per_page: 50 },
                            }, abort.signal);
                            if (!valid())
                                return;
                            if (!Number.isSafeInteger(response.totalCount) ||
                                response.totalCount < 0 ||
                                response.images.length > 50)
                                throw new Error("The refreshed image page is invalid.");
                            target =
                                response.totalCount === 0
                                    ? 0
                                    : Math.min(target, response.totalCount);
                            const finalPage = Math.floor((Math.max(1, target) - 1) / 50) + 1;
                            if (!target || finalPage === page)
                                break;
                            page = finalPage;
                        }
                        const order = ++sequence;
                        const synchronized = [];
                        response.images.forEach((image, index) => {
                            const at = (page - 1) * 50 + index + 1;
                            if (at <= response.totalCount)
                                merge(at, image, order, read, synchronized);
                        });
                        if (target && !records.get(target)?.image)
                            throw new Error("The refreshed position is missing.");
                        writes?.synchronizeReads(synchronized);
                        position = target;
                        acceptedTotal = order;
                        snapshot = Object.freeze({
                            ...snapshot,
                            totalCount: response.totalCount,
                            totalCountKnown: true,
                            refreshing: false,
                            refreshFailed: false,
                            image: records.get(position)?.image ?? null,
                            notice: null,
                        });
                        clearTimeout(refreshTimer);
                        refreshRequest = undefined;
                        publish();
                        ensure();
                    }
                    catch {
                        fail();
                    }
                    finally {
                        read?.release();
                    }
                })();
                return "accepted";
            },
            getSnapshot: () => snapshot,
            imageAt: (at) => records.get(at)?.image ?? null,
            setVisiblePositions(positions) {
                if (stopped ||
                    disposed ||
                    (positions.length === visiblePositions.length &&
                        positions.every((at, index) => at === visiblePositions[index])))
                    return;
                visiblePositions = positions;
                cancelOutsideRange();
                ensure();
            },
            getMediaDemand() {
                const neighbors = browsingWindow(position, snapshot.totalCount, 25);
                const neighborPositions = new Set(neighbors);
                const at = (radius) => (position > snapshot.totalCount &&
                    snapshot.image &&
                    snapshot.totalCount > 0
                    ? [position]
                    : radius === 25
                        ? neighbors
                        : browsingWindow(position, snapshot.totalCount, radius)).flatMap((at, distance) => {
                    const record = records.get(at);
                    return record?.image && record.status !== "unavailable"
                        ? [{ image: record.image, distance }]
                        : [];
                });
                return {
                    collectionVersion: snapshot.collectionVersion,
                    current: snapshot.dataStatus === "empty" ||
                        snapshot.dataStatus === "unavailable"
                        ? null
                        : snapshot.image,
                    thumbnails: [
                        ...at(25),
                        ...visiblePositions
                            .filter((value) => !neighborPositions.has(value))
                            .flatMap((value) => {
                            const record = records.get(value);
                            return record?.image && record.status !== "unavailable"
                                ? [
                                    {
                                        image: record.image,
                                        distance: Math.abs(value - position),
                                    },
                                ]
                                : [];
                        }),
                    ],
                    originals: at(1),
                    cachedImages: [...records.values()].flatMap((record) => record.image && record.status !== "unavailable" ? [record.image] : []),
                };
            },
            acceptMetadata(fields) {
                if (stopped || disposed)
                    return;
                for (const [at, record] of records) {
                    if (record.image?.id === fields.id)
                        merge(at, { paths: {}, ...fields }, ++sequence);
                }
                snapshot = Object.freeze({
                    ...snapshot,
                    image: snapshot.refreshing
                        ? snapshot.image?.id === fields.id
                            ? readonlyCopy({ ...snapshot.image, ...fields })
                            : snapshot.image
                        : (records.get(position)?.image ?? null),
                });
                publish();
            },
            start() {
                if (snapshot.positionCheck === "pending")
                    checkPosition();
                ensure();
            },
            requireMetadata(required) {
                if (metadataRequired === required)
                    return;
                metadataRequired = required;
                ensure();
            },
            stop,
            subscribe(listener) {
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
            select(command) {
                if (stopped || disposed)
                    return "ignored";
                if (command.type === "retry-position") {
                    if (snapshot.positionCheck !== "failed")
                        return "ignored";
                    snapshot = Object.freeze({ ...snapshot, positionCheck: "retrying" });
                    checkPosition();
                    publish();
                    return "accepted";
                }
                if (snapshot.refreshing) {
                    if (command.type === "retry-data" &&
                        snapshot.refreshFailed &&
                        refreshEntry &&
                        refreshKey)
                        return this.refresh(refreshEntry, refreshKey, true);
                    return "ignored";
                }
                if (!snapshot.totalCountKnown && command.type !== "retry-data")
                    return "ignored";
                if (command.type === "retry-metadata") {
                    const failed = records.get(position);
                    if (!failed?.metadataFailed && failed?.status !== "failed")
                        return "ignored";
                    records.set(position, {
                        ...failed,
                        metadataFailed: false,
                        status: failed.status === "failed" ? "retrying" : failed.status,
                    });
                    ensure();
                    return "accepted";
                }
                if (command.type === "retry-data") {
                    const failed = records.get(position);
                    if (failed?.status !== "failed")
                        return "ignored";
                    records.set(position, { ...failed, status: "retrying" });
                    ensure();
                    return "accepted";
                }
                if (positionBlocked(snapshot))
                    return "ignored";
                const steps = command.type === "jump" ? 1 : (command.steps ?? 1);
                if (!Number.isSafeInteger(steps) || steps < 1)
                    return "invalid";
                const total = snapshot.totalCount;
                const direction = command.type === "next" ? 1 : -1;
                // Compute the position before the final step without loading intermediate images.
                // Preserve the notice produced by repeated single steps, including wraparound.
                const initial = position > total ? (direction > 0 ? 0 : total + 1) : position;
                const previous = steps === 1 || !total
                    ? initial
                    : ((((initial - 1 + direction * ((steps - 1) % total)) % total) +
                        total) %
                        total) +
                        1;
                const target = command.type === "jump" ? command.position : previous + direction;
                if (command.type === "jump" &&
                    (!Number.isSafeInteger(target) ||
                        target < 1 ||
                        target > snapshot.totalCount)) {
                    notify("invalid-position");
                    publish();
                    return "invalid";
                }
                if (snapshot.totalCount === 0 ||
                    (snapshot.totalCount === 1 && position === 1))
                    return "ignored";
                selection++;
                selectionKind = command.type === "jump" ? "jump" : "step";
                notify(target > snapshot.totalCount
                    ? "wrap-start"
                    : target < 1
                        ? "wrap-end"
                        : null);
                position =
                    target > snapshot.totalCount
                        ? 1
                        : target < 1
                            ? snapshot.totalCount
                            : target;
                cancelOutsideRange();
                const cached = records.get(position);
                if (snapshot.positionCheck && command.type === "jump" && !cached?.image) {
                    // An explicit jump to an uncached position supersedes the opening request.
                    cancelLocation();
                    records.clear();
                    snapshot = Object.freeze({ ...snapshot, positionCheck: null });
                }
                else if (snapshot.positionCheck && !cached?.image) {
                    pendingSteps = {
                        from: pendingSteps?.from ?? initial,
                        delta: ((pendingSteps?.delta ?? 0) + direction * (steps % total)) % total,
                    };
                }
                else {
                    pendingSteps = undefined;
                }
                if (cached) {
                    records.delete(position);
                    records.set(position, cached);
                }
                snapshot = Object.freeze({ ...snapshot, image: cached?.image ?? null });
                ensure();
                return "accepted";
            },
            dispose() {
                if (disposed)
                    return;
                stop();
                disposed = true;
                clearTimeout(noticeTimer);
                for (const [key, request] of requests)
                    cancel(key, request);
                records.clear();
                retained?.dispose();
                listeners.clear();
                snapshot = Object.freeze({
                    ...snapshot,
                    entry: Object.freeze({ ...context, images: Object.freeze([]) }),
                    image: null,
                    dataRetrying: false,
                    resources: counts(),
                });
            },
        };
    }

    const placeholder = `data:image/svg+xml,${encodeURIComponent(placeholderSvg)}`;
    /** React owns the shell; the strip owns its window, media patches and motion. */
    function createFilmstripUI(React) {
        return React.memo(function Filmstrip({ session, locale, }) {
            const surface = React.useRef(null);
            const track = React.useRef(null);
            React.useLayoutEffect(() => {
                const node = surface.current;
                if (!node || !track.current)
                    return;
                const browser = createBrowserFilmstripDisplay();
                const messages = messagesFor(locale).viewer.filmstrip;
                browser.track(track.current);
                const detach = session.attachFilmstripDisplay(browser.display);
                const unbind = bindFilmstripInput(node, session);
                let lastFilmstrip = session.getSnapshot().filmstrip;
                let lastMedia = session.getSnapshot().media.thumbnails;
                let lastPosition = -1;
                let wasVisible = false;
                let visibleKey = "";
                let shellKey = "";
                const select = (position) => session.dispatch({
                    type: "select-filmstrip",
                    position,
                    source: "filmstrip",
                });
                const update = () => {
                    const snapshot = session.getSnapshot();
                    const filmstrip = snapshot.filmstrip;
                    if (filmstrip.visible)
                        wasVisible = true;
                    else if (snapshot.status === "open")
                        wasVisible = false;
                    const visible = filmstrip.visible || (snapshot.status === "closing" && wasVisible);
                    const disabled = positionBlocked(snapshot) ||
                        snapshot.refreshing ||
                        snapshot.initialLoadFailed ||
                        !snapshot.totalCountKnown;
                    const nextShellKey = `${visible}:${disabled}:${filmstrip.height}:${filmstrip.lift}:${filmstrip.bottom}`;
                    if (nextShellKey !== shellKey) {
                        shellKey = nextShellKey;
                        node.hidden = !visible;
                        node.inert = !visible || disabled;
                        node.setAttribute("aria-disabled", String(disabled));
                        node.setAttribute("aria-hidden", String(!visible));
                        node.classList.toggle("glide-filmstrip-hidden", !visible);
                        node.style.height = `${filmstrip.height + filmstrip.lift}px`;
                        node.style.bottom = `calc(${filmstrip.bottom}px + env(safe-area-inset-bottom, 0px))`;
                        node.style.setProperty("--glide-filmstrip-height", `${filmstrip.height}px`);
                    }
                    if (filmstrip.visible &&
                        (filmstrip !== lastFilmstrip ||
                            snapshot.media.thumbnails !== lastMedia ||
                            snapshot.position !== lastPosition)) {
                        lastFilmstrip = filmstrip;
                        lastMedia = snapshot.media.thumbnails;
                        lastPosition = snapshot.position;
                        const media = new Map(lastMedia.map((item) => [item.imageId, item.url]));
                        browser.update(filmstrip.items.map((item) => {
                            const label = messages.selectImage.replace("{position}", String(item.position));
                            const url = item.imageId ? media.get(item.imageId) : null;
                            return {
                                position: item.position,
                                label,
                                title: item.title || label,
                                selected: item.position === snapshot.position,
                                url: url ?? placeholder,
                                placeholder: !url,
                            };
                        }), select);
                    }
                    const ids = filmstrip.visible
                        ? filmstrip.items
                            .filter((item) => item.x < filmstrip.center * 2 && item.x + item.width > 0)
                            .flatMap((item) => (item.imageId ? [item.imageId] : []))
                        : [];
                    const key = JSON.stringify(ids);
                    if (key !== visibleKey) {
                        // Set before dispatch: media updates may notify synchronously.
                        visibleKey = key;
                        session.dispatch({
                            type: "set-visible-media",
                            imageIds: ids,
                            source: "layout",
                        });
                    }
                };
                const unsubscribe = session.subscribe(update);
                update();
                return () => {
                    unsubscribe();
                    unbind();
                    detach();
                    browser.track(null);
                    session.dispatch({
                        type: "set-visible-media",
                        imageIds: [],
                        source: "layout",
                    });
                };
            }, [session, locale]);
            return (React.createElement("nav", { ref: surface, className: "glide-filmstrip", "aria-label": messagesFor(locale).viewer.filmstrip.title },
                React.createElement("div", { ref: track, className: "glide-filmstrip-track" })));
        });
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$z = [["path", { "d": "M12 6a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "key": "svg-0" }], ["path", { "d": "M4 6l8 0", "key": "svg-1" }], ["path", { "d": "M16 6l4 0", "key": "svg-2" }], ["path", { "d": "M6 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "key": "svg-3" }], ["path", { "d": "M4 12l2 0", "key": "svg-4" }], ["path", { "d": "M10 12l10 0", "key": "svg-5" }], ["path", { "d": "M15 18a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "key": "svg-6" }], ["path", { "d": "M4 18l11 0", "key": "svg-7" }], ["path", { "d": "M19 18l1 0", "key": "svg-8" }]];
    const IconAdjustmentsHorizontal = createReactComponent("outline", "adjustments-horizontal", "AdjustmentsHorizontal", __iconNode$z);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$y = [["path", { "d": "M12 20h-6a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2h6", "key": "svg-0" }], ["path", { "d": "M18 14v7", "key": "svg-1" }], ["path", { "d": "M18 3v7", "key": "svg-2" }], ["path", { "d": "M15 18l3 3l3 -3", "key": "svg-3" }], ["path", { "d": "M15 6l3 -3l3 3", "key": "svg-4" }]];
    const IconArrowAutofitHeight = createReactComponent("outline", "arrow-autofit-height", "ArrowAutofitHeight", __iconNode$y);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$x = [["path", { "d": "M4 12v-6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v6", "key": "svg-0" }], ["path", { "d": "M10 18h-7", "key": "svg-1" }], ["path", { "d": "M21 18h-7", "key": "svg-2" }], ["path", { "d": "M6 15l-3 3l3 3", "key": "svg-3" }], ["path", { "d": "M18 15l3 3l-3 3", "key": "svg-4" }]];
    const IconArrowAutofitWidth = createReactComponent("outline", "arrow-autofit-width", "ArrowAutofitWidth", __iconNode$x);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$w = [["path", { "d": "M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10", "key": "svg-0" }], ["path", { "d": "M7 12v-3h3", "key": "svg-1" }], ["path", { "d": "M17 12v3h-3", "key": "svg-2" }]];
    const IconAspectRatio = createReactComponent("outline", "aspect-ratio", "AspectRatio", __iconNode$w);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$v = [["path", { "d": "M5 12l5 5l10 -10", "key": "svg-0" }]];
    const IconCheck = createReactComponent("outline", "check", "Check", __iconNode$v);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$u = [["path", { "d": "M20.042 16.045a9 9 0 0 0 -12.087 -12.087m-2.318 1.677a9 9 0 1 0 12.725 12.73", "key": "svg-0" }], ["path", { "d": "M3 3l18 18", "key": "svg-1" }]];
    const IconCircleOff = createReactComponent("outline", "circle-off", "CircleOff", __iconNode$u);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$t = [["path", { "d": "M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0", "key": "svg-0" }], ["path", { "d": "M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0", "key": "svg-1" }], ["path", { "d": "M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0", "key": "svg-2" }]];
    const IconDots = createReactComponent("outline", "dots", "Dots", __iconNode$t);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$s = [["path", { "d": "M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2", "key": "svg-0" }], ["path", { "d": "M7 11l5 5l5 -5", "key": "svg-1" }], ["path", { "d": "M12 4l0 12", "key": "svg-2" }]];
    const IconDownload = createReactComponent("outline", "download", "Download", __iconNode$s);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$r = [["path", { "d": "M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6", "key": "svg-0" }], ["path", { "d": "M11 16a1 1 0 1 0 2 0a1 1 0 0 0 -2 0", "key": "svg-1" }], ["path", { "d": "M8 11v-4a4 4 0 1 1 8 0v4", "key": "svg-2" }]];
    const IconLock = createReactComponent("outline", "lock", "Lock", __iconNode$r);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$q = [["path", { "d": "M5 13a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2l0 -6", "key": "svg-0" }], ["path", { "d": "M11 16a1 1 0 1 0 2 0a1 1 0 1 0 -2 0", "key": "svg-1" }], ["path", { "d": "M8 11v-5a4 4 0 0 1 8 0", "key": "svg-2" }]];
    const IconLockOpen = createReactComponent("outline", "lock-open", "LockOpen", __iconNode$q);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$p = [["path", { "d": "M4 8v-2a2 2 0 0 1 2 -2h2", "key": "svg-0" }], ["path", { "d": "M4 16v2a2 2 0 0 0 2 2h2", "key": "svg-1" }], ["path", { "d": "M16 4h2a2 2 0 0 1 2 2v2", "key": "svg-2" }], ["path", { "d": "M16 20h2a2 2 0 0 0 2 -2v-2", "key": "svg-3" }]];
    const IconMaximize = createReactComponent("outline", "maximize", "Maximize", __iconNode$p);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$o = [["path", { "d": "M15 19v-2a2 2 0 0 1 2 -2h2", "key": "svg-0" }], ["path", { "d": "M15 5v2a2 2 0 0 0 2 2h2", "key": "svg-1" }], ["path", { "d": "M5 15h2a2 2 0 0 1 2 2v2", "key": "svg-2" }], ["path", { "d": "M5 9h2a2 2 0 0 0 2 -2v-2", "key": "svg-3" }]];
    const IconMinimize = createReactComponent("outline", "minimize", "Minimize", __iconNode$o);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$n = [["path", { "d": "M5 12l14 0", "key": "svg-0" }]];
    const IconMinus = createReactComponent("outline", "minus", "Minus", __iconNode$n);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$m = [["path", { "d": "M9 4h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h2a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2z", "key": "svg-0" }], ["path", { "d": "M17 4h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h2a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2z", "key": "svg-1" }]];
    const IconPlayerPauseFilled = createReactComponent("filled", "player-pause-filled", "PlayerPauseFilled", __iconNode$m);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$l = [["path", { "d": "M6 4v16a1 1 0 0 0 1.524 .852l13 -8a1 1 0 0 0 0 -1.704l-13 -8a1 1 0 0 0 -1.524 .852z", "key": "svg-0" }]];
    const IconPlayerPlayFilled = createReactComponent("filled", "player-play-filled", "PlayerPlayFilled", __iconNode$l);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$k = [["path", { "d": "M12 5l0 14", "key": "svg-0" }], ["path", { "d": "M5 12l14 0", "key": "svg-1" }]];
    const IconPlus = createReactComponent("outline", "plus", "Plus", __iconNode$k);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$j = [["path", { "d": "M15 4.55a8 8 0 0 0 -6 14.9m0 -4.45v5h-5", "key": "svg-0" }], ["path", { "d": "M18.37 7.16l0 .01", "key": "svg-1" }], ["path", { "d": "M13 19.94l0 .01", "key": "svg-2" }], ["path", { "d": "M16.84 18.37l0 .01", "key": "svg-3" }], ["path", { "d": "M19.37 15.1l0 .01", "key": "svg-4" }], ["path", { "d": "M19.94 11l0 .01", "key": "svg-5" }]];
    const IconRotate2 = createReactComponent("outline", "rotate-2", "Rotate2", __iconNode$j);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$i = [["path", { "d": "M12 16h4v4", "key": "svg-0" }], ["path", { "d": "M19.458 11.042c.86 -2.366 .722 -4.58 -.6 -5.9c-2.272 -2.274 -7.185 -1.045 -10.973 2.743c-3.788 3.788 -5.017 8.701 -2.744 10.974c2.227 2.226 6.987 1.093 10.74 -2.515", "key": "svg-1" }]];
    const IconRotate360 = createReactComponent("outline", "rotate-360", "Rotate360", __iconNode$i);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$h = [["path", { "d": "M9 4.55a8 8 0 0 1 6 14.9m0 -4.45v5h5", "key": "svg-0" }], ["path", { "d": "M5.63 7.16l0 .01", "key": "svg-1" }], ["path", { "d": "M4.06 11l0 .01", "key": "svg-2" }], ["path", { "d": "M4.63 15.1l0 .01", "key": "svg-3" }], ["path", { "d": "M7.16 18.37l0 .01", "key": "svg-4" }], ["path", { "d": "M11 19.94l0 .01", "key": "svg-5" }]];
    const IconRotateClockwise2 = createReactComponent("outline", "rotate-clockwise-2", "RotateClockwise2", __iconNode$h);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$g = [["path", { "d": "M15 6l.01 0", "key": "svg-0" }], ["path", { "d": "M3 6a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v8a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3l0 -8", "key": "svg-1" }], ["path", { "d": "M3 13l4 -4a3 5 0 0 1 3 0l4 4", "key": "svg-2" }], ["path", { "d": "M13 12l2 -2a3 5 0 0 1 3 0l3 3", "key": "svg-3" }], ["path", { "d": "M8 21l.01 0", "key": "svg-4" }], ["path", { "d": "M12 21l.01 0", "key": "svg-5" }], ["path", { "d": "M16 21l.01 0", "key": "svg-6" }]];
    const IconSlideshow = createReactComponent("outline", "slideshow", "Slideshow", __iconNode$g);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$f = [["path", { "d": "M6 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "key": "svg-0" }], ["path", { "d": "M2 12a6 6 0 0 1 6 -6h8a6 6 0 0 1 6 6a6 6 0 0 1 -6 6h-8a6 6 0 0 1 -6 -6", "key": "svg-1" }]];
    const IconToggleLeft = createReactComponent("outline", "toggle-left", "ToggleLeft", __iconNode$f);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$e = [["path", { "d": "M14 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "key": "svg-0" }], ["path", { "d": "M2 12a6 6 0 0 1 6 -6h8a6 6 0 0 1 6 6a6 6 0 0 1 -6 6h-8a6 6 0 0 1 -6 -6", "key": "svg-1" }]];
    const IconToggleRight = createReactComponent("outline", "toggle-right", "ToggleRight", __iconNode$e);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$d = [["path", { "d": "M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0", "key": "svg-0" }], ["path", { "d": "M7 10l6 0", "key": "svg-1" }], ["path", { "d": "M10 7l0 6", "key": "svg-2" }], ["path", { "d": "M21 21l-6 -6", "key": "svg-3" }]];
    const IconZoomIn = createReactComponent("outline", "zoom-in", "ZoomIn", __iconNode$d);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$c = [["path", { "d": "M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0", "key": "svg-0" }], ["path", { "d": "M7 10l6 0", "key": "svg-1" }], ["path", { "d": "M21 21l-6 -6", "key": "svg-2" }]];
    const IconZoomOut = createReactComponent("outline", "zoom-out", "ZoomOut", __iconNode$c);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$b = [["path", { "d": "M21 21l-6 -6", "key": "svg-0" }], ["path", { "d": "M3.268 12.043a7.017 7.017 0 0 0 6.634 4.957a7.012 7.012 0 0 0 7.043 -6.131a7 7 0 0 0 -5.314 -7.672a7.021 7.021 0 0 0 -8.241 4.403", "key": "svg-1" }], ["path", { "d": "M3 4v4h4", "key": "svg-2" }]];
    const IconZoomReset = createReactComponent("outline", "zoom-reset", "ZoomReset", __iconNode$b);

    function positiveDimensions(size) {
        return size && size.width > 0 && size.height > 0 ? size : null;
    }
    function primaryFile(image) {
        const files = image?.visual_files;
        const file = files?.[0];
        let kind;
        if (!file)
            kind = files?.length === 0 ? "no-file" : "unknown";
        else if (file.__typename !== "VideoFile")
            kind = "image";
        else
            kind = file.video_codec === "gif" ? "gif" : "video";
        const supportsImageOperations = kind === "image" || kind === "gif";
        return {
            file,
            kind,
            dimensions: positiveDimensions(file),
            supportsImageOperations,
            // A thumbnail can arrive before the file list.
            thumbnailUrl: kind === "no-file" ? null : (image?.paths.thumbnail ?? null),
            originalUrl: supportsImageOperations ? (image?.paths.image ?? null) : null,
        };
    }
    function primaryFileName(file) {
        return file?.basename || file?.path?.split(/[\\/]/).at(-1) || "";
    }
    function primaryFileDownload(image) {
        const { file } = primaryFile(image);
        const url = image?.paths.image;
        return file && url ? { url, filename: primaryFileName(file) } : null;
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$a = [["path", { "d": "M18 4l3 3l-3 3", "key": "svg-0" }], ["path", { "d": "M18 20l3 -3l-3 -3", "key": "svg-1" }], ["path", { "d": "M3 7h3a5 5 0 0 1 5 5a5 5 0 0 0 5 5h5", "key": "svg-2" }], ["path", { "d": "M21 7h-5a4.978 4.978 0 0 0 -3 1m-4 8a4.984 4.984 0 0 1 -3 1h-3", "key": "svg-3" }]];
    const IconArrowsShuffle = createReactComponent("outline", "arrows-shuffle", "ArrowsShuffle", __iconNode$a);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$9 = [["path", { "d": "M4 12v-3a3 3 0 0 1 3 -3h13m-3 -3l3 3l-3 3", "key": "svg-0" }], ["path", { "d": "M20 12v3a3 3 0 0 1 -3 3h-13m3 3l-3 -3l3 -3", "key": "svg-1" }]];
    const IconRepeat = createReactComponent("outline", "repeat", "Repeat", __iconNode$9);

    function createSlideshowSettings(React) {
        return function SlideshowSettings({ session, snapshot, locale, }) {
            const messages = messagesFor(locale).viewer.slideshow;
            const { delay, loop, random } = snapshot.slideshow;
            const [editing, setEditing] = React.useState(false);
            const [draft, setDraft] = React.useState("");
            const input = React.useRef(null);
            React.useEffect(() => {
                if (!editing)
                    return;
                input.current?.focus();
                input.current?.select();
            }, [editing]);
            const setDelay = (value) => {
                session.dispatch({ type: "set-slideshow-delay", value, source: "menu" });
                setEditing(false);
            };
            return (React.createElement(React.Fragment, null,
                React.createElement("div", { className: "glide-submenu-input-row" },
                    React.createElement("span", null, messages.interval),
                    React.createElement("div", { className: "glide-stepper" },
                        React.createElement("button", { className: "glide-stepper-button", type: "button", "aria-label": messages.subtractSecond, title: messages.subtractSecond, disabled: delay <= 1, onClick: () => setDelay(String(delay - 1)) },
                            React.createElement(IconMinus, { size: 12, stroke: 1.8, "aria-hidden": "true" })),
                        editing ? (React.createElement("input", { ref: input, className: "glide-stepper-input", "aria-label": messages.editInterval, type: "text", inputMode: "numeric", maxLength: 2, value: draft, onChange: (event) => setDraft(event.target.value.replace(/\D/g, "").slice(0, 2)), onBlur: () => setDelay(draft), onKeyDown: (event) => {
                                event.stopPropagation();
                                if (event.key === "Enter") {
                                    event.preventDefault();
                                    setDelay(draft);
                                }
                                if (event.key === "Escape") {
                                    event.preventDefault();
                                    setEditing(false);
                                }
                            } })) : (React.createElement("button", { className: "glide-stepper-value", type: "button", "aria-label": messages.editInterval, title: messages.editInterval, onClick: () => {
                                setDraft(String(delay));
                                setEditing(true);
                            } },
                            delay,
                            "s")),
                        React.createElement("button", { className: "glide-stepper-button", type: "button", "aria-label": messages.addSecond, title: messages.addSecond, disabled: delay >= 60, onClick: () => setDelay(String(delay + 1)) },
                            React.createElement(IconPlus, { size: 12, stroke: 1.8, "aria-hidden": "true" })))),
                React.createElement("button", { className: "glide-menu-item", type: "button", role: "menuitemcheckbox", "aria-label": messages.loop, "aria-checked": loop, onClick: () => session.dispatch({ type: "toggle-slideshow-loop", source: "menu" }) },
                    React.createElement("span", { className: "glide-menu-item-left" },
                        React.createElement(IconRepeat, { size: 16, stroke: 1.8, "aria-hidden": "true" }),
                        React.createElement("span", null, messages.loop)),
                    loop ? (React.createElement(IconToggleRight, { className: "glide-menu-selection", size: 18, stroke: 1.8, "aria-hidden": "true" })) : (React.createElement(IconToggleLeft, { size: 18, stroke: 1.8, "aria-hidden": "true" }))),
                React.createElement("button", { className: "glide-menu-item", type: "button", role: "menuitemcheckbox", "aria-label": messages.shuffle, "aria-checked": random, onClick: () => session.dispatch({
                        type: "toggle-slideshow-random",
                        source: "menu",
                    }) },
                    React.createElement("span", { className: "glide-menu-item-left" },
                        React.createElement(IconArrowsShuffle, { size: 16, stroke: 1.8, "aria-hidden": "true" }),
                        React.createElement("span", null, messages.shuffle)),
                    random ? (React.createElement(IconToggleRight, { className: "glide-menu-selection", size: 18, stroke: 1.8, "aria-hidden": "true" })) : (React.createElement(IconToggleLeft, { size: 18, stroke: 1.8, "aria-hidden": "true" })))));
        };
    }

    function imageViewFeedback(view, messages) {
        const action = view.feedback;
        if (!action)
            return null;
        if (action.type === "zoom")
            return `${Math.round(action.zoom * 100)}%`;
        if (action.type === "lock")
            return action.locked ? messages.zoom.locked : messages.zoom.unlocked;
        if (action.type === "rotation")
            return {
                0: messages.rotation.none,
                [-90]: messages.rotation.left,
                90: messages.rotation.right,
                180: messages.rotation.halfTurn,
            }[action.rotation];
        return {
            "fit-window": messages.viewMode.fitWindow,
            "fit-width": messages.viewMode.fitWidth,
            "fit-height": messages.viewMode.fitHeight,
            original: messages.viewMode.originalSize,
        }[action.mode];
    }
    function createImageControls(api) {
        const React = api.React;
        const SlideshowSettings = createSlideshowSettings(React);
        return function ImageControls({ session, snapshot, locale, }) {
            const messages = messagesFor(locale).viewer;
            const view = snapshot.view;
            const enabled = snapshot.status === "open" && view.enabled;
            const [open, setOpen] = React.useState(false);
            const [submenu, setSubmenu] = React.useState(null);
            const menu = React.useRef(null);
            const toggle = React.useRef(null);
            const enterSubmenu = React.useRef(false);
            React.useLayoutEffect(() => {
                if (!submenu || !enterSubmenu.current)
                    return;
                enterSubmenu.current = false;
                menu.current
                    ?.querySelector(".submenu-active .glide-submenu button:not(:disabled)")
                    ?.focus();
            }, [submenu]);
            React.useEffect(() => {
                if (!open)
                    return;
                const dismiss = (event) => {
                    if (event.target instanceof Node &&
                        !menu.current?.contains(event.target) &&
                        !toggle.current?.contains(event.target))
                        setOpen(false);
                };
                document.addEventListener("pointerdown", dismiss);
                return () => document.removeEventListener("pointerdown", dismiss);
            }, [open]);
            const hoverSubmenu = (event, key) => {
                if (event.pointerType === "mouse" &&
                    (menu.current?.getBoundingClientRect().width ?? 0) >= 399)
                    setSubmenu(key);
            };
            const handleMenuKey = (event) => {
                if (event.key === "Tab")
                    return;
                event.stopPropagation();
                const target = event.target;
                if (!(target instanceof HTMLElement))
                    return;
                if (target.closest("input, textarea, select, [contenteditable='true']"))
                    return;
                const panel = event.currentTarget;
                const nested = target.closest(".glide-submenu");
                if (event.key === "Escape" || event.key === "ArrowLeft") {
                    event.preventDefault();
                    if (submenu) {
                        panel
                            .querySelector(".submenu-active > .glide-submenu-toggle")
                            ?.focus();
                        setSubmenu(null);
                    }
                    else if (event.key === "Escape")
                        setOpen(false);
                    return;
                }
                if (event.key === "ArrowRight") {
                    const group = target.closest(".glide-menu-group");
                    if (!nested && group?.dataset.submenu) {
                        event.preventDefault();
                        if (submenu === group.dataset.submenu) {
                            group
                                .querySelector(".glide-submenu button:not(:disabled)")
                                ?.focus();
                        }
                        else {
                            enterSubmenu.current = true;
                            setSubmenu(group.dataset.submenu);
                        }
                    }
                    return;
                }
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
                    return;
                event.preventDefault();
                const scope = nested ?? panel;
                const buttons = Array.from(scope.querySelectorAll("button:not(:disabled)")).filter((button) => button.closest(".glide-submenu") === nested);
                const index = buttons.indexOf(target);
                const next = event.key === "Home"
                    ? 0
                    : event.key === "End"
                        ? buttons.length - 1
                        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
                            buttons.length;
                buttons[next]?.focus();
            };
            const send = (command) => session.dispatch(command);
            const modes = [
                {
                    mode: "fit-window",
                    label: messages.viewMode.fitWindow,
                    Icon: IconAspectRatio,
                },
                {
                    mode: "fit-width",
                    label: messages.viewMode.fitWidth,
                    Icon: IconArrowAutofitWidth,
                },
                {
                    mode: "fit-height",
                    label: messages.viewMode.fitHeight,
                    Icon: IconArrowAutofitHeight,
                },
                {
                    mode: "original",
                    label: messages.viewMode.originalSize,
                    Icon: IconZoomReset,
                },
            ];
            const rotations = [
                { rotation: 0, label: messages.rotation.none, Icon: IconCircleOff },
                { rotation: -90, label: messages.rotation.left, Icon: IconRotate2 },
                {
                    rotation: 90,
                    label: messages.rotation.right,
                    Icon: IconRotateClockwise2,
                },
                { rotation: 180, label: messages.rotation.halfTurn, Icon: IconRotate360 },
            ];
            const tool = (label, icon, command, selected = false, disabled = !enabled) => (React.createElement("button", { key: label, className: `glide-tool-btn${selected ? " active" : ""}`, type: "button", "aria-label": label, title: label, "aria-pressed": selected, disabled: disabled, onClick: () => send(command) }, icon));
            const item = (label, icon, action, selected, disabled = !enabled, rootAction = false) => (React.createElement("button", { key: label, className: "glide-menu-item", type: "button", "aria-label": label, role: selected === undefined ? "menuitem" : "menuitemradio", ...(selected === undefined ? {} : { "aria-checked": selected }), disabled: disabled, onPointerEnter: rootAction ? (event) => hoverSubmenu(event, null) : undefined, onClick: action },
                React.createElement("span", { className: "glide-menu-item-left" },
                    icon,
                    React.createElement("span", null, label)),
                selected ? (React.createElement(IconCheck, { className: "glide-menu-selection", size: 15, stroke: 1.8, "aria-hidden": "true" })) : null));
            const toggleItem = (label, icon, checked, action, extension = false) => (React.createElement("button", { className: extension
                    ? "glide-menu-item glide-menu-item-extension"
                    : "glide-menu-item", type: "button", role: "menuitemcheckbox", "aria-label": label, "aria-checked": checked, disabled: !extension && !enabled, onPointerEnter: extension ? (event) => hoverSubmenu(event, null) : undefined, onClick: action },
                React.createElement("span", { className: "glide-menu-item-left" },
                    icon,
                    React.createElement("span", null, label)),
                checked ? (React.createElement(IconToggleRight, { className: "glide-menu-selection", size: 18, stroke: 1.8, "aria-hidden": "true" })) : (React.createElement(IconToggleLeft, { size: 18, stroke: 1.8, "aria-hidden": "true" }))));
            const group = (key, label, icon, children) => (React.createElement("div", { className: `glide-menu-group${submenu === key ? " submenu-active" : ""}`, "data-submenu": key, onPointerEnter: (event) => hoverSubmenu(event, key) },
                React.createElement("button", { className: "glide-menu-item glide-submenu-toggle", type: "button", role: "menuitem", "aria-haspopup": "true", "aria-label": label, "aria-expanded": submenu === key, onClick: () => setSubmenu(submenu === key ? null : key) },
                    React.createElement("span", { className: "glide-menu-item-left" },
                        icon,
                        React.createElement("span", null, label)),
                    React.createElement(IconChevronRight, { className: "glide-menu-arrow", size: 13, stroke: 1.8, "aria-hidden": "true" })),
                submenu === key ? (React.createElement("fieldset", { className: "glide-submenu", "aria-label": label }, children)) : null));
            return (React.createElement(React.Fragment, null,
                snapshot.extensionOpen ? (React.createElement("div", { className: "glide-extension-toolbar", role: "toolbar", "aria-label": messages.zoom.title },
                    React.createElement("div", { className: "glide-tool-capsule" },
                        tool(messages.zoom.out, React.createElement(IconMinus, { size: 18, stroke: 1.8, "aria-hidden": "true" }), { type: "zoom-out", source: "button" }),
                        React.createElement("button", { className: "glide-tool-scale", type: "button", "aria-label": messages.zoom.reset, title: messages.zoom.reset, disabled: !enabled, onClick: () => send({ type: "reset-zoom", source: "button" }) }, view.zoom === null ? "—" : `${Math.round(view.zoom * 100)}%`),
                        tool(messages.zoom.in, React.createElement(IconPlus, { size: 18, stroke: 1.8, "aria-hidden": "true" }), { type: "zoom-in", source: "button" }),
                        tool(view.locked ? messages.zoom.unlock : messages.zoom.lock, view.locked ? (React.createElement(IconLock, { size: 18, stroke: 1.8, "aria-hidden": "true" })) : (React.createElement(IconLockOpen, { size: 18, stroke: 1.8, "aria-hidden": "true" })), { type: "toggle-zoom-lock", source: "button" }, view.locked)),
                    React.createElement("div", { className: "glide-tool-capsule" }, rotations.map(({ rotation, label, Icon }) => tool(label, React.createElement(Icon, { size: 18, stroke: 1.8, "aria-hidden": "true" }), { type: "set-rotation", rotation, source: "button" }, view.rotation === rotation))),
                    React.createElement("div", { className: "glide-tool-capsule" }, modes.map(({ mode, label, Icon }) => tool(label, React.createElement(Icon, { size: 18, stroke: 1.8, "aria-hidden": "true" }), { type: "set-view-mode", mode, source: "button" }, view.mode === mode, snapshot.status !== "open" ||
                        (mode === "original" && !enabled)))))) : null,
                React.createElement("button", { ref: toggle, className: `glide-tool-btn glide-menu-toggle${open ? " active" : ""}`, type: "button", title: messages.toolbar.menu, "aria-label": messages.toolbar.menu, "aria-expanded": open, disabled: snapshot.status !== "open", onClick: () => {
                        setOpen(!open);
                        setSubmenu(null);
                    } },
                    React.createElement(IconDots, { size: 20, stroke: 1.8, "aria-hidden": "true" })),
                open ? (React.createElement("div", { className: "glide-menu-wrapper", ref: menu, "data-glide-keyboard-owner": true },
                    React.createElement("div", { className: "glide-menu-panel", role: "menu", "aria-label": messages.toolbar.menu, onKeyDown: handleMenuKey },
                        group("slideshow", messages.slideshow.settings, React.createElement(IconSlideshow, { size: 16, stroke: 1.8, "aria-hidden": "true" }), React.createElement(SlideshowSettings, { session: session, snapshot: snapshot, locale: locale })),
                        group("view", messages.viewMode.title, React.createElement(IconAspectRatio, { size: 16, stroke: 1.8, "aria-hidden": "true" }), modes.map(({ mode, label, Icon }) => item(label, React.createElement(Icon, { size: 16, stroke: 1.8, "aria-hidden": "true" }), () => send({ type: "set-view-mode", mode, source: "menu" }), view.mode === mode, snapshot.status !== "open" ||
                            (mode === "original" && !enabled)))),
                        group("zoom", messages.zoom.title, React.createElement(IconZoomIn, { size: 16, stroke: 1.8, "aria-hidden": "true" }), React.createElement(React.Fragment, null,
                            item(messages.zoom.in, React.createElement(IconZoomIn, { size: 16, stroke: 1.8, "aria-hidden": "true" }), () => send({ type: "zoom-in", source: "menu" })),
                            item(messages.zoom.out, React.createElement(IconZoomOut, { size: 16, stroke: 1.8, "aria-hidden": "true" }), () => send({ type: "zoom-out", source: "menu" })),
                            item(messages.viewMode.originalSize, React.createElement(IconZoomReset, { size: 16, stroke: 1.8, "aria-hidden": "true" }), () => send({ type: "actual-size", source: "menu" })),
                            React.createElement("div", { className: "glide-menu-divider" }),
                            toggleItem(messages.zoom.lock, React.createElement(IconLock, { size: 16, stroke: 1.8, "aria-hidden": "true" }), view.locked, () => send({ type: "toggle-zoom-lock", source: "menu" })))),
                        group("rotation", messages.rotation.title, React.createElement(IconRotateClockwise2, { size: 16, stroke: 1.8, "aria-hidden": "true" }), rotations.map(({ rotation, label, Icon }) => item(label, React.createElement(Icon, { size: 16, stroke: 1.8, "aria-hidden": "true" }), () => send({ type: "set-rotation", rotation, source: "menu" }), view.rotation === rotation))),
                        toggleItem(messages.toolbar.showExtension, React.createElement(IconAdjustmentsHorizontal, { size: 16, stroke: 1.8, "aria-hidden": "true" }), snapshot.extensionOpen, () => session.dispatch({
                            type: "toggle-extension",
                            source: "menu",
                        }), true),
                        React.createElement("div", { className: "glide-menu-divider" }),
                        item(messages.download.original, React.createElement(IconDownload, { size: 16, stroke: 1.8, "aria-hidden": "true" }), () => session.dispatch({
                            type: "download-original",
                            source: "menu",
                        }), undefined, snapshot.status !== "open" ||
                            !primaryFileDownload(snapshot.image), true)))) : null,
                React.createElement("button", { className: `glide-tool-btn${snapshot.slideshow.playing ? " active" : ""}`, type: "button", "aria-label": snapshot.slideshow.playing
                        ? messages.slideshow.stop
                        : messages.slideshow.play, title: snapshot.slideshow.playing
                        ? messages.slideshow.stop
                        : messages.slideshow.play, "aria-pressed": snapshot.slideshow.playing, disabled: snapshot.status !== "open" ||
                        snapshot.totalCount < 2 ||
                        positionBlocked(snapshot), onClick: () => session.dispatch({ type: "toggle-slideshow", source: "button" }) }, snapshot.slideshow.playing ? (React.createElement(IconPlayerPauseFilled, { size: 20, "aria-hidden": "true" })) : (React.createElement(IconPlayerPlayFilled, { size: 20, "aria-hidden": "true" }))),
                React.createElement("button", { className: `glide-tool-btn glide-fullscreen-btn${snapshot.browserActions.fullscreen ? " active" : ""}`, type: "button", title: snapshot.browserActions.fullscreen
                        ? messages.fullscreen.exit
                        : messages.fullscreen.enter, "aria-label": snapshot.browserActions.fullscreen
                        ? messages.fullscreen.exit
                        : messages.fullscreen.enter, "aria-pressed": snapshot.browserActions.fullscreen, disabled: snapshot.status !== "open", onClick: () => session.dispatch({ type: "toggle-fullscreen", source: "button" }) }, snapshot.browserActions.fullscreen ? (React.createElement(IconMinimize, { size: 20, stroke: 1.8, "aria-hidden": "true" })) : (React.createElement(IconMaximize, { size: 20, stroke: 1.8, "aria-hidden": "true" })))));
        };
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$8 = [["path", { "d": "M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6", "key": "svg-0" }], ["path", { "d": "M11 13l9 -9", "key": "svg-1" }], ["path", { "d": "M15 4h5v5", "key": "svg-2" }]];
    const IconExternalLink = createReactComponent("outline", "external-link", "ExternalLink", __iconNode$8);

    function createBrowserInformationDisplay(node) {
        const transform = (position) => `translate3d(0, ${(1 - position) * 100}%, 0)`;
        return {
            render(position) {
                node.style.transform =
                    node.ownerDocument.defaultView &&
                        node.ownerDocument.defaultView.innerWidth < 1024
                        ? transform(position)
                        : "";
            },
            animate(spring, finish) {
                const window = node.ownerDocument.defaultView;
                if (!window ||
                    window.innerWidth >= 1024 ||
                    !window.CSS?.supports("animation-timing-function", spring.easing))
                    throw new Error("Information animations are unavailable.");
                const effect = node.animate([
                    { transform: transform(spring.low) },
                    { transform: transform(spring.high) },
                ], { duration: spring.duration, easing: spring.easing, fill: "both" });
                effect.startTime = node.ownerDocument.timeline.currentTime;
                effect.onfinish = finish;
                return {
                    currentTime: () => typeof effect.currentTime === "number" ? effect.currentTime : 0,
                    cancel() {
                        effect.onfinish = null;
                        effect.cancel();
                    },
                };
            },
        };
    }
    function bindInformationHandle(node, session) {
        const window = node.ownerDocument.defaultView;
        if (!window)
            return () => { };
        let active = null;
        const send = (event, type) => session.handleInformationInput({
            type,
            pointerId: event.pointerId,
            pointerType: event.pointerType === "touch"
                ? "touch"
                : event.pointerType === "pen"
                    ? "pen"
                    : "mouse",
            button: event.button,
            x: event.clientX,
            y: event.clientY,
        });
        const down = (event) => {
            if (!session.getSnapshot().information.dragging)
                active = null;
            if (active !== null || send(event, "pointerdown") !== "accepted")
                return;
            active = event.pointerId;
            event.preventDefault();
            if (event.isTrusted && node.setPointerCapture) {
                try {
                    node.setPointerCapture(active);
                }
                catch {
                    /* Window listeners retain the accepted pointer. */
                }
            }
        };
        const move = (event) => {
            if (event.pointerId !== active)
                return;
            send(event, event.type === "pointerup" ? "pointerup" : "pointermove");
            event.preventDefault();
            if (event.type === "pointerup")
                active = null;
        };
        const cancel = (event) => {
            if (event.pointerId !== active)
                return;
            session.handleInformationInput({
                type: event.type === "pointercancel" ? "pointercancel" : "lostpointercapture",
                pointerId: event.pointerId,
            });
            active = null;
        };
        node.addEventListener("pointerdown", down);
        window.addEventListener("pointermove", move, { passive: false });
        window.addEventListener("pointerup", move, { passive: false });
        window.addEventListener("pointercancel", cancel);
        node.addEventListener("lostpointercapture", cancel);
        return () => {
            node.removeEventListener("pointerdown", down);
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", move);
            window.removeEventListener("pointercancel", cancel);
            node.removeEventListener("lostpointercapture", cancel);
            if (active !== null && node.hasPointerCapture?.(active))
                node.releasePointerCapture(active);
            active = null;
        };
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$7 = [["path", { "d": "M17 7l-10 10", "key": "svg-0" }], ["path", { "d": "M8 7l9 0l0 9", "key": "svg-1" }]];
    const IconArrowUpRight = createReactComponent("outline", "arrow-up-right", "ArrowUpRight", __iconNode$7);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$6 = [["path", { "d": "M6 15l6 -6l6 6", "key": "svg-0" }]];
    const IconChevronUp = createReactComponent("outline", "chevron-up", "ChevronUp", __iconNode$6);

    let segmenter;
    function characters(text) {
        if (typeof Intl.Segmenter !== "function")
            return Array.from(text);
        segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
        return Array.from(segmenter.segment(text), (part) => part.segment);
    }
    // Keep the final character, any ellipsis and the icon together on the last line.
    function tail(text) {
        const ellipsis = text.endsWith("...") ? "..." : "";
        const parts = characters(ellipsis ? text.slice(0, -3) : text);
        return {
            leading: parts.slice(0, -1).join(""),
            trailing: (parts.at(-1) ?? "") + ellipsis,
        };
    }
    function truncate(text, compact, fits) {
        if (fits(text))
            return text;
        const parts = characters(text);
        const candidate = (count) => {
            if (!compact)
                return `${parts.slice(0, count).join("").trimEnd()}...`;
            const end = Math.floor(count / 2);
            return `${parts.slice(0, count - end).join("")}...${end ? parts.slice(-end).join("") : ""}`;
        };
        let low = 0, high = Math.max(0, parts.length - 1);
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (fits(candidate(middle)))
                low = middle;
            else
                high = middle - 1;
        }
        return candidate(low);
    }
    function createInformationText(React) {
        function PanelTitle({ text, active, }) {
            const label = React.useRef(null);
            const probe = React.useRef(null);
            const width = React.useRef(0);
            const fitted = React.useRef(new Map());
            const [result, setResult] = React.useState({ text: "", value: "..." });
            React.useEffect(() => {
                // Fonts may finish loading while the panel is inactive.
                fitted.current.clear();
            }, [active]);
            React.useEffect(() => {
                const node = label.current;
                const measuring = probe.current;
                if (!active || !node || !measuring)
                    return;
                let frame;
                let measured = false;
                const compactQuery = window.matchMedia?.("(max-width: 1023px)");
                const normalized = text.replace(/\s+/g, " ").trim();
                let context;
                // This absolute, contained copy never changes the visible title's layout.
                const copy = document.createElement("span");
                copy.style.display = "block";
                const leading = document.createTextNode("");
                const ending = document.createElement("span");
                ending.className = "glide-title-tail";
                const trailing = document.createTextNode("");
                const icon = node.querySelector("svg")?.cloneNode(true);
                ending.append(trailing);
                if (icon)
                    ending.append(icon);
                copy.append(leading, ending);
                const measure = () => {
                    frame = undefined;
                    const available = width.current;
                    if (available <= 0)
                        return;
                    measured = true;
                    const style = getComputedStyle(node);
                    const compact = compactQuery?.matches ?? window.innerWidth < 1024;
                    const key = JSON.stringify([
                        normalized,
                        available,
                        compact,
                        style.font,
                        style.fontFamily,
                        style.fontSize,
                        style.fontWeight,
                        style.fontStyle,
                        style.fontStretch,
                        style.textTransform,
                        style.lineHeight,
                        style.letterSpacing,
                        style.wordSpacing,
                        style.fontKerning,
                        style.fontFeatureSettings,
                        style.fontVariationSettings,
                        style.direction,
                        style.wordBreak,
                        style.overflowWrap,
                    ]);
                    const commit = (value) => setResult((previous) => previous.text === text && previous.value === value
                        ? previous
                        : { text, value });
                    const cached = fitted.current.get(key);
                    if (cached !== undefined) {
                        commit(cached);
                        return;
                    }
                    // A definite contained box keeps candidate layout from resizing ancestors.
                    measuring.style.width = `${available}px`;
                    measuring.style.height = `${Number.parseFloat(style.lineHeight) * (compact ? 1 : 3)}px`;
                    measuring.replaceChildren(copy);
                    if (compact && context === undefined)
                        context = node.ownerDocument.createElement("canvas").getContext("2d");
                    const lineHeight = Number.parseFloat(style.lineHeight);
                    const fitsDOM = (value) => {
                        const parts = tail(value);
                        leading.data = parts.leading;
                        trailing.data = parts.trailing;
                        return (copy.scrollWidth <= available + 0.5 &&
                            copy.getBoundingClientRect().height <=
                                lineHeight * (compact ? 1 : 3) + 0.5);
                    };
                    let value;
                    if (compact && context) {
                        context.font =
                            style.font ||
                                `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
                        context.fontKerning = style.fontKerning;
                        if ("letterSpacing" in context)
                            context.letterSpacing = style.letterSpacing;
                        if ("wordSpacing" in context)
                            context.wordSpacing = style.wordSpacing;
                        // The fixed icon is 14px wide with a 4px leading gap.
                        const measureText = context.measureText.bind(context);
                        value = truncate(normalized, true, (candidate) => measureText(candidate).width + 18 <= available);
                        // Browser text shaping can differ from Canvas (fallback fonts, ligatures).
                        if (!fitsDOM(value))
                            value = truncate(normalized, true, fitsDOM);
                    }
                    else
                        value = truncate(normalized, compact, fitsDOM);
                    fitted.current.set(key, value);
                    if (fitted.current.size > 64) {
                        const oldest = fitted.current.keys().next().value;
                        if (oldest !== undefined)
                            fitted.current.delete(oldest);
                    }
                    commit(value);
                };
                const schedule = () => {
                    frame ??= requestAnimationFrame(measure);
                };
                const observer = typeof ResizeObserver === "function"
                    ? new ResizeObserver((entries) => {
                        const available = entries[0]?.contentRect.width ?? 0;
                        if (available === width.current && measured)
                            return;
                        width.current = available;
                        // ResizeObserver runs after layout; read typography before writes.
                        if (frame !== undefined)
                            cancelAnimationFrame(frame);
                        measure();
                    })
                    : undefined;
                observer?.observe(node);
                const resized = () => {
                    if (!observer)
                        width.current = node.getBoundingClientRect().width;
                    schedule();
                };
                if (!observer)
                    resized();
                compactQuery?.addEventListener("change", schedule);
                window.addEventListener("resize", resized);
                const fontsChanged = () => {
                    fitted.current.clear();
                    schedule();
                };
                document.fonts?.addEventListener("loadingdone", fontsChanged);
                return () => {
                    if (frame !== undefined)
                        cancelAnimationFrame(frame);
                    observer?.disconnect();
                    compactQuery?.removeEventListener("change", schedule);
                    window.removeEventListener("resize", resized);
                    document.fonts?.removeEventListener("loadingdone", fontsChanged);
                };
            }, [text, active]);
            // Commit text only after measurement; a one-line placeholder would collapse
            // the header between two multiline titles.
            const visible = tail(result.value);
            return (React.createElement("span", { className: "glide-title-label", ref: label },
                React.createElement("span", { className: "glide-title-text" },
                    visible.leading,
                    React.createElement("span", { className: "glide-title-tail" },
                        visible.trailing,
                        React.createElement(IconArrowUpRight, { size: 14, "aria-hidden": "true" }))),
                React.createElement("span", { className: "glide-title-measure", ref: probe, "aria-hidden": "true" })));
        }
        function Description({ text, locale, active, }) {
            const messages = messagesFor(locale).viewer.information;
            const element = React.useRef(null);
            const [expanded, setExpanded] = React.useState(false);
            const [overflow, setOverflow] = React.useState(false);
            React.useEffect(() => {
                const node = element.current;
                if (!active || !node)
                    return;
                let frame;
                const measure = () => {
                    frame = undefined;
                    // scrollHeight includes the clamped text; expansion need not be toggled.
                    const lineHeight = Number.parseFloat(getComputedStyle(node).lineHeight);
                    setOverflow(node.scrollHeight > lineHeight * 3 + 1);
                };
                const schedule = () => {
                    frame ??= requestAnimationFrame(measure);
                };
                let observedWidth = -1;
                const observer = typeof ResizeObserver === "function"
                    ? new ResizeObserver((entries) => {
                        const nextWidth = entries[0]?.contentRect.width ?? 0;
                        if (nextWidth === observedWidth)
                            return;
                        observedWidth = nextWidth;
                        if (frame !== undefined)
                            cancelAnimationFrame(frame);
                        measure();
                    })
                    : undefined;
                if (observer)
                    observer.observe(node);
                else
                    schedule();
                window.addEventListener("resize", schedule);
                document.fonts?.addEventListener("loadingdone", schedule);
                return () => {
                    if (frame !== undefined)
                        cancelAnimationFrame(frame);
                    observer?.disconnect();
                    window.removeEventListener("resize", schedule);
                    document.fonts?.removeEventListener("loadingdone", schedule);
                };
            }, [text, active]);
            return (React.createElement("div", { className: "glide-description-block" },
                React.createElement("div", { ref: element, className: `glide-description${expanded ? " expanded" : ""}` }, text),
                overflow ? (React.createElement("button", { type: "button", className: "glide-expand-description", "aria-expanded": expanded, onClick: () => setExpanded(!expanded) },
                    expanded ? messages.showLess : messages.readMore,
                    expanded ? (React.createElement(IconChevronUp, { size: 11 })) : (React.createElement(IconChevronDown, { size: 11 })))) : null));
        }
        return {
            PanelTitle: React.memo(PanelTitle),
            Description: React.memo(Description),
        };
    }

    const interval = 200;
    function sameContent(a, b) {
        return (a.image === b.image &&
            a.metadataStatus === b.metadataStatus &&
            a.ratingEditable === b.ratingEditable &&
            a.oCountEditable === b.oCountEditable &&
            a.ratingWrite === b.ratingWrite &&
            a.oCountWrite === b.oCountWrite);
    }
    /** A trailing update always delivers the latest selection, even after input stops. */
    function createInformationUpdates(session) {
        let snapshot = session.getSnapshot();
        let lastUpdate = Date.now();
        let timer;
        const listeners = new Set();
        let unsubscribe;
        const cancel = () => {
            if (timer !== undefined)
                clearTimeout(timer);
            timer = undefined;
        };
        const update = () => {
            const next = session.getSnapshot();
            const immediate = next.status !== snapshot.status ||
                next.information.visible !== snapshot.information.visible;
            if (!immediate &&
                (!next.information.visible || sameContent(snapshot, next))) {
                cancel();
                return;
            }
            const remaining = interval - (Date.now() - lastUpdate);
            if (!immediate && remaining > 0) {
                timer ??= setTimeout(() => {
                    timer = undefined;
                    update();
                }, remaining);
                return;
            }
            cancel();
            snapshot = next;
            lastUpdate = Date.now();
            for (const listener of listeners)
                listener();
        };
        return {
            getSnapshot: () => snapshot,
            subscribe(listener) {
                listeners.add(listener);
                if (!unsubscribe)
                    unsubscribe = session.subscribe(update);
                update();
                return () => {
                    listeners.delete(listener);
                    if (listeners.size)
                        return;
                    unsubscribe?.();
                    unsubscribe = undefined;
                    cancel();
                };
            },
        };
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$5 = [["path", { "d": "M7.502 19.423c2.602 2.105 6.395 2.105 8.996 0c2.602 -2.105 3.262 -5.708 1.566 -8.546l-4.89 -7.26c-.42 -.625 -1.287 -.803 -1.936 -.397a1.376 1.376 0 0 0 -.41 .397l-4.893 7.26c-1.695 2.838 -1.035 6.441 1.567 8.546", "key": "svg-0" }]];
    const IconDroplet = createReactComponent("outline", "droplet", "Droplet", __iconNode$5);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$4 = [["path", { "d": "M10.708 2.372a2.382 2.382 0 0 0 -.71 .686l-4.892 7.26c-1.981 3.314 -1.22 7.466 1.767 9.882c2.969 2.402 7.286 2.402 10.254 0c2.987 -2.416 3.748 -6.569 1.795 -9.836l-4.919 -7.306c-.722 -1.075 -2.192 -1.376 -3.295 -.686z", "key": "svg-0" }]];
    const IconDropletFilled = createReactComponent("filled", "droplet-filled", "DropletFilled", __iconNode$4);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$3 = [["path", { "d": "M19.95 11a8 8 0 1 0 -.5 4m.5 5v-5h-5", "key": "svg-0" }]];
    const IconRotate = createReactComponent("outline", "rotate", "Rotate", __iconNode$3);

    function createOCountControl(api) {
        const React = api.React;
        return function OCountControl({ session, snapshot, locale, }) {
            const [expanded, setExpanded] = React.useState(false);
            const { common, viewer } = messagesFor(locale);
            const count = snapshot.image?.o_counter;
            if (count == null)
                return null;
            const status = snapshot.oCountWrite.status;
            const editable = snapshot.oCountEditable &&
                snapshot.status === "open" &&
                !snapshot.refreshing;
            const disabled = !editable || status === "recovering" || status === "blocked";
            const icon = count > 0 ? React.createElement(IconDropletFilled, { size: 16 }) : React.createElement(IconDroplet, { size: 16 });
            return (React.createElement("div", { className: "glide-o-count-block" },
                React.createElement("fieldset", { className: "glide-o-count", "aria-label": `O Count: ${count}` }, snapshot.oCountEditable ? (React.createElement(React.Fragment, null,
                    React.createElement("button", { type: "button", className: "glide-o-count-trigger", "aria-label": "O Count +1", title: "O Count +1", disabled: disabled, onClick: () => session.dispatch({
                            type: "increment-o-count",
                            source: "o-count",
                        }) },
                        icon,
                        React.createElement("span", { className: "glide-o-count-value" }, count)),
                    React.createElement("button", { type: "button", className: `glide-o-count-more${expanded ? " expanded" : ""}`, disabled: !editable, "aria-expanded": expanded, "aria-controls": `glide-o-count-actions-${snapshot.image?.id}`, "aria-label": expanded ? viewer.oCount.collapse : viewer.oCount.expand, title: expanded ? viewer.oCount.collapse : viewer.oCount.expand, onClick: () => setExpanded(!expanded) },
                        React.createElement(IconChevronRight, { size: 13 })),
                    React.createElement("div", { id: `glide-o-count-actions-${snapshot.image?.id}`, className: `glide-o-count-drawer${expanded ? " open" : ""}`, "aria-hidden": !expanded },
                        React.createElement("button", { type: "button", className: "glide-o-count-action", "aria-label": viewer.oCount.decrement, title: viewer.oCount.decrement, tabIndex: expanded ? 0 : -1, disabled: disabled || count === 0, onClick: () => session.dispatch({
                                type: "decrement-o-count",
                                source: "o-count",
                            }) },
                            React.createElement(IconMinus, { size: 13 })),
                        React.createElement("button", { type: "button", className: "glide-o-count-action", "aria-label": viewer.oCount.reset, title: viewer.oCount.reset, tabIndex: expanded ? 0 : -1, disabled: disabled || count === 0, onClick: () => session.dispatch({
                                type: "reset-o-count",
                                source: "o-count",
                            }) },
                            React.createElement(IconRotate, { size: 13 }))))) : (React.createElement(React.Fragment, null,
                    icon,
                    React.createElement("span", { className: "glide-o-count-value" }, count)))),
                status === "blocked" ? (React.createElement("button", { type: "button", className: "glide-o-count-retry", disabled: !editable, onClick: () => session.dispatch({ type: "retry-o-count", source: "o-count" }) }, viewer.oCount.retry)) : status === "saving" || status === "recovering" ? (React.createElement("output", { className: "glide-o-count-status" }, status === "recovering" ? viewer.oCount.recovering : common.saving)) : null));
        };
    }

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$2 = [["path", { "d": "M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4", "key": "svg-0" }], ["path", { "d": "M13.5 6.5l4 4", "key": "svg-1" }]];
    const IconPencil = createReactComponent("outline", "pencil", "Pencil", __iconNode$2);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode$1 = [["path", { "d": "M12 17.75l-6.172 3.245l1.179 -6.873l-5 -4.867l6.9 -1l3.086 -6.253l3.086 6.253l6.9 1l-5 4.867l1.179 6.873l-6.158 -3.245", "key": "svg-0" }]];
    const IconStar = createReactComponent("outline", "star", "Star", __iconNode$1);

    /**
     * @license @tabler/icons-react v3.51.0 - MIT
     *
     * This source code is licensed under the MIT license.
     * See the LICENSE file in the root directory of this source tree.
     */


    const __iconNode = [["path", { "d": "M8.243 7.34l-6.38 .925l-.113 .023a1 1 0 0 0 -.44 1.684l4.622 4.499l-1.09 6.355l-.013 .11a1 1 0 0 0 1.464 .944l5.706 -3l5.693 3l.1 .046a1 1 0 0 0 1.352 -1.1l-1.091 -6.355l4.624 -4.5l.078 -.085a1 1 0 0 0 -.633 -1.62l-6.38 -.926l-2.852 -5.78a1 1 0 0 0 -1.794 0l-2.853 5.78z", "key": "svg-0" }]];
    const IconStarFilled = createReactComponent("filled", "star-filled", "StarFilled", __iconNode);

    function createRatingControl(api) {
        const React = api.React;
        return function RatingControl({ session, snapshot, decimal, locale, }) {
            const { common, viewer } = messagesFor(locale);
            const rating = snapshot.ratingWrite.targetRating100 !== undefined
                ? snapshot.ratingWrite.targetRating100
                : snapshot.image?.rating100;
            const value = rating ? String(rating / (decimal ? 10 : 20)) : "";
            const [draft, setDraft] = React.useState(null);
            const [invalid, setInvalid] = React.useState(false);
            const [hover, setHover] = React.useState(0);
            const [feedback, setFeedback] = React.useState({ generation: 0, stars: 0 });
            const container = React.useRef(null);
            const input = React.useRef(null);
            const editable = snapshot.ratingEditable &&
                snapshot.status === "open" &&
                !snapshot.refreshing;
            const cancel = () => {
                setDraft(null);
                setInvalid(false);
            };
            React.useEffect(() => {
                setDraft(null);
                setInvalid(false);
            }, [decimal]);
            React.useEffect(() => {
                if (!feedback.stars)
                    return;
                const timer = window.setTimeout(() => {
                    setFeedback((previous) => ({ ...previous, stars: 0 }));
                }, 450);
                return () => window.clearTimeout(timer);
            }, [feedback]);
            React.useEffect(() => {
                if (draft === null)
                    return;
                input.current?.focus();
                input.current?.select();
                const dismiss = (event) => {
                    if (event.target instanceof Node &&
                        !container.current?.contains(event.target)) {
                        setDraft(null);
                        setInvalid(false);
                    }
                };
                document.addEventListener("pointerdown", dismiss);
                return () => document.removeEventListener("pointerdown", dismiss);
            }, [draft === null]);
            if (rating === undefined)
                return null;
            const submit = (text, system) => session.dispatch({
                type: "set-rating",
                value: text,
                system,
                source: "rating",
            });
            const ratedStars = Math.round((rating ?? 0) / 20);
            const displayedValue = !decimal && hover > 0 ? hover : value;
            const numberClass = `glide-rating-number${displayedValue ? "" : " unrated"}`;
            const preview = hover > 0 && hover !== ratedStars;
            const stars = preview ? hover : ratedStars;
            const starIcon = (star) => !preview && star <= ratedStars ? (React.createElement(IconStarFilled, { size: 17 })) : (React.createElement(IconStar, { size: 17 }));
            return (React.createElement("div", { className: "glide-rating-block", ref: container },
                React.createElement("fieldset", { className: "glide-rating", "aria-label": `${viewer.rating.title}: ${value || viewer.rating.unrated}`, onMouseLeave: () => setHover(0) },
                    decimal ? (React.createElement("span", { className: "glide-rating-stars", "aria-hidden": "true" },
                        React.createElement("span", { className: value ? "rated" : undefined }, value ? React.createElement(IconStarFilled, { size: 17 }) : React.createElement(IconStar, { size: 17 })))) : (React.createElement("span", { className: "glide-rating-stars" }, [1, 2, 3, 4, 5].map((star) => snapshot.ratingEditable ? (React.createElement("button", { key: star, type: "button", disabled: !editable, className: `glide-rating-star${!preview && star <= stars ? " rated" : ""}${preview && star <= hover ? " preview-active" : ""}`, "aria-label": viewer.rating.rateStars.replace("{stars}", String(star)), "aria-pressed": star <= ratedStars, onMouseEnter: () => {
                            if (window.matchMedia?.("(min-width: 1024px) and (hover: hover)").matches)
                                setHover(star);
                        }, onClick: () => {
                            cancel();
                            setHover(0);
                            const clear = rating === star * 20;
                            if (submit(clear ? "" : String(star), "stars") ===
                                "accepted")
                                setFeedback((previous) => ({
                                    generation: previous.generation + 1,
                                    stars: clear ? 0 : star,
                                }));
                        } },
                        React.createElement("span", { key: star <= feedback.stars ? feedback.generation : star, className: star <= feedback.stars
                                ? "glide-star-feedback"
                                : undefined, style: { animationDelay: `${(star - 1) * 0.05}s` }, onAnimationEnd: () => {
                                if (star === feedback.stars)
                                    setFeedback((previous) => ({
                                        ...previous,
                                        stars: 0,
                                    }));
                            } }, starIcon(star)))) : (React.createElement("span", { key: star, className: star <= stars ? "rated" : undefined, "aria-hidden": "true" }, starIcon(star)))))),
                    draft !== null && snapshot.ratingEditable ? (React.createElement("form", { className: `glide-rating-edit${invalid ? " invalid" : ""}`, noValidate: true, onSubmit: (event) => {
                            event.preventDefault();
                            const result = submit(draft, decimal ? "decimal" : "stars");
                            if (result === "accepted")
                                cancel();
                            else if (result === "invalid")
                                setInvalid(true);
                        } },
                        React.createElement("input", { ref: input, type: "text", disabled: !editable, inputMode: "decimal", className: "glide-rating-input", "aria-label": viewer.rating.edit, "aria-invalid": invalid, "aria-describedby": invalid
                                ? `glide-rating-error-${snapshot.image?.id}`
                                : undefined, value: draft, onChange: (event) => {
                                setDraft(event.target.value);
                                setInvalid(false);
                            }, onBlur: cancel, onKeyDown: (event) => {
                                if (event.key === "Escape") {
                                    event.preventDefault();
                                    cancel();
                                }
                            } }))) : snapshot.ratingEditable ? (React.createElement("button", { type: "button", disabled: !editable, className: numberClass, title: viewer.rating.edit, "aria-label": viewer.rating.edit, onClick: () => {
                            setDraft(value);
                            setInvalid(false);
                        } },
                        displayedValue || viewer.rating.unrated,
                        React.createElement(IconPencil, { size: 13, stroke: 1.8, "aria-hidden": "true" }))) : (React.createElement("span", { className: numberClass }, value || viewer.rating.unrated))),
                invalid ? (React.createElement("span", { id: `glide-rating-error-${snapshot.image?.id}`, className: "glide-rating-error", role: "alert" }, viewer.rating.invalid
                    .replace("{min}", decimal ? "0.05" : "0.03")
                    .replace("{max}", decimal ? "10" : "5"))) : null,
                snapshot.ratingWrite.status === "saving" ||
                    snapshot.ratingWrite.status === "recovering" ? (React.createElement("output", { className: "glide-rating-status" }, snapshot.ratingWrite.status === "recovering"
                    ? viewer.rating.recovering
                    : common.saving)) : null));
        };
    }

    function filename(path) {
        return path?.split(/[\\/]/).at(-1) ?? "";
    }
    function galleryTitle(gallery) {
        return (gallery.title ||
            filename(gallery.files?.[0]?.path) ||
            filename(gallery.folder?.path));
    }
    function sizeLabel(bytes) {
        const unit = bytes >= 1073741824 ? 3 : bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0;
        return `${Number((bytes / 1024 ** unit).toFixed(2))} ${["B", "KiB", "MiB", "GiB"][unit]}`;
    }
    function createInformationPanel(api) {
        const React = api.React;
        const RatingControl = createRatingControl(api);
        const OCountControl = createOCountControl(api);
        const { PanelTitle, Description } = createInformationText(React);
        // Edits retain immediate feedback without refreshing titles and metadata.
        const Actions = React.memo(function InformationActions({ session, snapshot, decimal, locale, }) {
            const read = React.useMemo(() => {
                let cached = snapshot;
                return () => {
                    if (!snapshot.information.visible)
                        return cached;
                    const next = session.getSnapshot();
                    if (next.image?.id !== snapshot.image?.id)
                        return cached;
                    if (next.status !== cached.status ||
                        next.refreshing !== cached.refreshing ||
                        next.ratingWrite !== cached.ratingWrite ||
                        next.oCountWrite !== cached.oCountWrite ||
                        next.ratingEditable !== cached.ratingEditable ||
                        next.oCountEditable !== cached.oCountEditable ||
                        next.image?.rating100 !== cached.image?.rating100 ||
                        next.image?.o_counter !== cached.image?.o_counter)
                        cached = next;
                    return cached;
                };
            }, [session, snapshot]);
            const subscribe = React.useCallback((listener) => snapshot.information.visible ? session.subscribe(listener) : () => { }, [session, snapshot.information.visible]);
            const current = React.useSyncExternalStore(subscribe, read);
            return (React.createElement("div", { className: "glide-information-actions" },
                React.createElement(RatingControl, { key: snapshot.image?.id, session: session, snapshot: current, decimal: decimal, locale: locale }),
                React.createElement(OCountControl, { key: `o-count:${snapshot.image?.id}`, session: session, snapshot: current, locale: locale })));
        });
        const Content = React.memo(function InformationContent({ session, snapshot, locale, }) {
            const { viewer } = messagesFor(locale);
            const history = api.libraries.ReactRouterDOM?.useHistory();
            const configuration = api.utils?.StashService.useConfiguration?.();
            const decimal = configuration?.data?.configuration.ui?.ratingSystemOptions?.type ===
                "decimal";
            const image = snapshot.image;
            const guardedSession = React.useMemo(() => ({
                ...session,
                dispatch(command) {
                    if (session.getSnapshot().image?.id !== image?.id &&
                        (command.source === "rating" ||
                            command.source === "o-count" ||
                            command.type === "retry-metadata"))
                        return "ignored";
                    return session.dispatch(command);
                },
            }), [session, image?.id]);
            const { file, dimensions } = primaryFile(image);
            const title = image?.title || primaryFileName(file);
            const enabled = snapshot.status === "open";
            const link = (path, label, className = "glide-entity-link", accessibleLabel) => (React.createElement("a", { href: history?.createHref({ pathname: path }) ?? path, className: className, title: accessibleLabel, "aria-label": accessibleLabel, onClick: (event) => {
                    if (event.defaultPrevented ||
                        event.button !== 0 ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.shiftKey)
                        return;
                    event.preventDefault();
                    if (!enabled)
                        return;
                    const completed = session.whenClosed();
                    session.close("link");
                    void completed.then(() => {
                        if (history)
                            history.push(path);
                        else
                            window.location.assign(path);
                    });
                } },
                label,
                className === "glide-information-title" ||
                    className === "glide-tag" ? null : (React.createElement(IconChevronRight, { size: 11 }))));
            const row = (label, value, vertical = false) => value ? (React.createElement("div", { className: `glide-meta-row${vertical ? " vertical" : ""}` },
                React.createElement("span", { className: "glide-meta-label" }, label),
                React.createElement("div", { className: "glide-meta-value" }, value))) : null;
            return (React.createElement("div", { className: "glide-information-content" },
                React.createElement("header", { className: "glide-information-header" },
                    React.createElement("div", { className: "glide-information-title-row" },
                        title && image ? (link(`/images/${encodeURIComponent(image.id)}`, React.createElement(PanelTitle, { text: title, active: snapshot.information.visible }), "glide-information-title", title)) : (React.createElement("span", null)),
                        React.createElement("button", { type: "button", className: "glide-tool-btn glide-information-close", "aria-label": viewer.information.close, title: viewer.information.close, disabled: !enabled, onClick: () => session.dispatch({
                                type: "toggle-information",
                                source: "button",
                            }) },
                            React.createElement(IconX, { size: 16, stroke: 1.8 }))),
                    React.createElement(Actions, { session: guardedSession, snapshot: snapshot, decimal: decimal, locale: locale })),
                React.createElement("div", { className: "glide-information-scroll" },
                    snapshot.metadataStatus === "loading" ? (React.createElement("output", { className: "glide-information-status" }, viewer.loading.data)) : snapshot.metadataStatus === "failed" ? (React.createElement("button", { type: "button", className: "glide-information-retry", disabled: !enabled, onClick: () => guardedSession.dispatch({
                            type: "retry-metadata",
                            source: "button",
                        }) }, viewer.information.loadFailed)) : null,
                    row(viewer.information.date, image?.date),
                    row(viewer.information.resolution, dimensions ? `${dimensions.width} × ${dimensions.height}` : null),
                    row(viewer.information.fileSize, typeof file?.size === "number" && file.size >= 0
                        ? sizeLabel(file.size)
                        : null),
                    row(viewer.information.code, image?.code),
                    row(viewer.information.photographer, image?.photographer),
                    row(viewer.information.performers, image?.performers?.some((entity) => entity.name)
                        ? image.performers
                            .filter((entity) => entity.name)
                            .map((entity) => (React.createElement(React.Fragment, { key: entity.id }, link(`/performers/${encodeURIComponent(entity.id)}`, entity.name))))
                        : null),
                    row(viewer.information.galleries, image?.galleries?.some((gallery) => galleryTitle(gallery))
                        ? image.galleries
                            .filter((gallery) => galleryTitle(gallery))
                            .map((gallery) => (React.createElement(React.Fragment, { key: gallery.id }, link(`/galleries/${encodeURIComponent(gallery.id)}`, galleryTitle(gallery)))))
                        : null),
                    row(viewer.information.studio, image?.studio?.name
                        ? link(`/studios/${encodeURIComponent(image.studio.id)}`, image.studio.name)
                        : null),
                    row(viewer.information.tags, image?.tags?.some((tag) => tag.name)
                        ? image.tags
                            .filter((tag) => tag.name)
                            .map((tag) => (React.createElement(React.Fragment, { key: tag.id }, link(`/tags/${encodeURIComponent(tag.id)}`, tag.name, "glide-tag"))))
                        : null),
                    row(viewer.information.description, image?.details ? (React.createElement(Description, { key: `${image.id}:${image.details}`, active: snapshot.information.visible, text: image.details, locale: locale })) : null, true),
                    row(viewer.information.links, image?.urls?.some((url) => url) ? (React.createElement("div", { className: "glide-external-links" }, image.urls
                        .filter((url) => url)
                        .map((url, index) => (React.createElement("a", { key: `${index}:${url}`, href: url, title: url, target: "_blank", rel: "noopener noreferrer", className: "glide-external-link" },
                        React.createElement(IconExternalLink, { size: 12 }),
                        React.createElement("span", null, url)))))) : null, true))));
        });
        return function InformationPanel({ session, snapshot, locale, }) {
            const updates = React.useMemo(() => createInformationUpdates(session), [session]);
            const content = React.useSyncExternalStore(updates.subscribe, updates.getSnapshot);
            const { viewer } = messagesFor(locale);
            const panel = React.useRef(null);
            const handle = React.useRef(null);
            React.useLayoutEffect(() => {
                const node = panel.current;
                return node
                    ? session.attachInformationDisplay(createBrowserInformationDisplay(node))
                    : undefined;
            }, [session]);
            React.useLayoutEffect(() => {
                const node = handle.current;
                return node ? bindInformationHandle(node, session) : undefined;
            }, [session]);
            return (React.createElement("aside", { className: "glide-information-panel", ref: panel, "data-glide-pointer-owner": "information", "aria-label": viewer.information.title, hidden: !snapshot.information.visible, onWheel: (event) => event.stopPropagation(), onTouchMove: (event) => event.stopPropagation() },
                React.createElement("button", { type: "button", className: "glide-drawer-handle", ref: handle, "aria-label": viewer.information.dragToClose, onClick: (event) => {
                        if (event.detail === 0)
                            session.dispatch({
                                type: "toggle-information",
                                source: "button",
                            });
                    } },
                    React.createElement("span", null)),
                React.createElement(Content, { session: session, snapshot: content, locale: locale })));
        };
    }

    function sameFields(a, b, ignored = []) {
        return Object.keys(a).every((key) => ignored.includes(key) || Reflect.get(a, key) === Reflect.get(b, key));
    }
    /** Cache only the presentation consumed by each subscriber; diagnostics stay live. */
    function createPresentationSnapshot(session, surface) {
        let previous;
        return () => {
            const next = session.getSnapshot();
            if (previous) {
                const same = sameFields(previous, next, ["media", "resources", "filmstrip"]) &&
                        sameFields(previous.filmstrip, next.filmstrip, ["items"]) &&
                        sameFields(previous.media, next.media, [
                            "resources",
                            "thumbnails",
                            "mainImages",
                            "dimensions",
                            "thumbnail",
                            "original",
                        ]) &&
                        previous.media.dimensions?.width === next.media.dimensions?.width &&
                        previous.media.dimensions?.height ===
                            next.media.dimensions?.height &&
                        sameFields(previous.media.thumbnail, next.media.thumbnail) &&
                        sameFields(previous.media.original, next.media.original);
                if (same)
                    return previous;
            }
            previous = next;
            return next;
        };
    }

    function createBrowserActions(publish, download) {
        let snapshot = Object.freeze({
            fullscreen: false,
            error: null,
        });
        let target = null;
        let unsubscribe = () => { };
        let pending = null;
        let stopped = false;
        const update = () => {
            if (stopped)
                return;
            snapshot = Object.freeze({
                ...snapshot,
                fullscreen: target?.isFullscreen() ?? false,
            });
            publish();
        };
        return {
            getSnapshot: () => snapshot,
            attach(next) {
                unsubscribe();
                target = next;
                unsubscribe = next.subscribe(update);
                update();
                return () => {
                    if (stopped || target !== next)
                        return;
                    unsubscribe();
                    target = null;
                };
            },
            toggle() {
                if (stopped || pending)
                    return "ignored";
                const current = target;
                if (!current)
                    return "ignored";
                const unavailable = current.isFullscreen()
                    ? null
                    : current.unavailableReason();
                if (unavailable) {
                    snapshot = Object.freeze({ ...snapshot, error: unavailable });
                    publish();
                    return "accepted";
                }
                const failed = (error) => {
                    if (stopped || target !== current)
                        return;
                    snapshot = Object.freeze({
                        ...snapshot,
                        error: error instanceof DOMException && error.name === "NotAllowedError"
                            ? "fullscreen-denied"
                            : "fullscreen-unavailable",
                    });
                    publish();
                };
                try {
                    const request = current.isFullscreen()
                        ? current.exit()
                        : current.request();
                    const operation = Promise.resolve(request)
                        .catch(failed)
                        .then(() => {
                        if (pending === operation)
                            pending = null;
                    });
                    pending = operation;
                }
                catch (error) {
                    failed(error);
                }
                return "accepted";
            },
            download(file) {
                if (stopped)
                    return "ignored";
                if (!file || !download) {
                    snapshot = Object.freeze({
                        ...snapshot,
                        error: "download-unavailable",
                    });
                    publish();
                    return "accepted";
                }
                try {
                    download(file);
                }
                catch {
                    snapshot = Object.freeze({ ...snapshot, error: "download-failed" });
                    publish();
                }
                return "accepted";
            },
            dismissError() {
                snapshot = Object.freeze({ ...snapshot, error: null });
                publish();
            },
            stop() {
                stopped = true;
                const current = target;
                const dispose = () => {
                    unsubscribe();
                    target = null;
                };
                const exitOwned = async () => {
                    if (!current?.ownsFullscreen())
                        return;
                    try {
                        await current.exit();
                    }
                    catch {
                        /* Closing remains available after a native rejection. */
                    }
                };
                if (pending)
                    return pending.then(exitOwned).finally(dispose);
                if (current?.ownsFullscreen())
                    return exitOwned().finally(dispose);
                dispose();
            },
        };
    }

    function canonical(value) {
        if (Array.isArray(value))
            return value.map(canonical);
        if (value && typeof value === "object")
            return Object.fromEntries(Object.entries(value)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, item]) => [key, canonical(item)]));
        return value;
    }
    /** Pagination and display mode do not change the browsing set. */
    function browsingIdentity(entry) {
        const { page: _page, per_page: _perPage, ...filter } = entry.variables.filter;
        return JSON.stringify(canonical({
            kind: entry.kind,
            source: entry.source,
            filter,
            image_filter: entry.variables.image_filter,
        }));
    }
    function writeChangesBrowsingSet(entry, field) {
        const sort = entry.variables.filter.sort;
        const sorts = field === "rating100" ? ["rating", "rating100"] : ["o_counter", "o_count"];
        const containsField = (value) => !!value &&
            typeof value === "object" &&
            Object.entries(value).some(([key, child]) => key === field || containsField(child));
        return (sorts.includes(sort ?? "") || containsField(entry.variables.image_filter));
    }

    const filmstripDuration = 350;
    const filmstripEasing = "cubic-bezier(0.25, 0.13, 0.26, 0.98)";
    function filmstripProgress(milliseconds) {
        const x = Math.max(0, Math.min(1, milliseconds / filmstripDuration));
        if (x === 0 || x === 1)
            return x;
        const cubic = (u, a, b) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u ** 2 * b + u ** 3;
        let low = 0;
        let high = 1;
        for (let i = 0; i < 30; i++) {
            const middle = (low + high) / 2;
            if (cubic(middle, 0.25, 0.26) < x)
                low = middle;
            else
                high = middle;
        }
        return cubic((low + high) / 2, 0.13, 0.98);
    }
    function mixFilmstrip(from, to, progress) {
        const mix = (a, b) => a + (b - a) * progress;
        const positions = new Set([...from.shapes, ...to.shapes].map((shape) => shape.position));
        return {
            position: mix(from.position, to.position),
            muted: to.muted,
            shapes: [...positions]
                .sort((a, b) => a - b)
                .map((position) => {
                const a = from.shapes.find((shape) => shape.position === position);
                const b = to.shapes.find((shape) => shape.position === position);
                return {
                    position,
                    expansion: mix(a?.expansion ?? 0, b?.expansion ?? 0),
                    weight: mix(a?.weight ?? 0, b?.weight ?? 0),
                };
            }),
        };
    }
    /** Projection is for visibility, diagnostics and tests, never an animation transport. */
    function filmstripItem(layout, pose, item) {
        const normal = layout.height * 0.75;
        let before = 0;
        let total = 0;
        let expansion = 0;
        let weight = 0;
        for (const shape of pose.shapes) {
            total += shape.expansion;
            if (shape.position < item.position)
                before += shape.expansion;
            if (shape.position === item.position) {
                expansion = shape.expansion;
                weight = shape.weight;
            }
        }
        return {
            ...item,
            x: layout.center +
                (item.position - pose.position) * (normal + layout.gap) -
                normal / 2 -
                total / 2 +
                before,
            y: weight ? -layout.lift * weight : 0,
            width: normal + expansion,
            opacity: pose.muted ? 0.65 : 0.65 + 0.35 * weight,
        };
    }
    const filmstripItems = ({ layout, pose }) => layout.items.map((item) => filmstripItem(layout, pose, item));
    /** Sample a native keyframe plan without reading layout or computed styles. */
    function sampleFilmstrip(transition, progress) {
        const frames = transition.frames;
        let index = 1;
        while (index < frames.length - 1 && (frames[index]?.offset ?? 1) < progress)
            index++;
        const a = frames[index - 1];
        const b = frames[index];
        if (!a || !b)
            throw new Error("Filmstrip motion requires two keyframes.");
        const fraction = Math.max(0, Math.min(1, (progress - a.offset) / (b.offset - a.offset || 1)));
        return mixFilmstrip(a.pose, b.pose, fraction);
    }

    function createFilmstrip(boundary, changed = () => { }) {
        let layout = {
            center: 0,
            height: 46,
            gap: 6,
            lift: 6,
            items: [],
        };
        let snapshot = {
            ...layout,
            visible: false,
            bottom: 12,
            items: [],
        };
        let pose = { position: 0, shapes: [] };
        let destination = pose;
        let position = 0;
        let total = 0;
        let stopped = false;
        let imageAt = () => null;
        let dimensions = null;
        let dimensionsPosition = 0;
        let target = null;
        let raf = null;
        let generation = 0;
        let motion = null;
        let done = null;
        let snapping = false;
        let immediate = false;
        let shared = null;
        let touch = null;
        const now = () => boundary?.now() ?? 0;
        const stride = () => layout.height * 0.75 + layout.gap;
        const thumbnail = (at) => {
            const image = imageAt(at);
            const size = at === dimensionsPosition && dimensions
                ? positiveDimensions(dimensions)
                : primaryFile(image).dimensions;
            const ratio = size ? size.width / size.height : 0.75;
            return {
                position: at,
                imageId: image?.id ?? null,
                title: image?.title ?? null,
                fullWidth: layout.height * Math.max(0.75, Math.min(16 / 9, ratio)),
            };
        };
        const selected = (at) => ({
            position: at,
            shapes: [
                {
                    position: at,
                    expansion: thumbnail(at).fullWidth - layout.height * 0.75,
                    weight: 1,
                },
            ],
        });
        const paint = (next) => {
            pose = next;
            target?.render({ layout, pose });
        };
        // Five neighbors bound media demand independently of the browser's fixed slots.
        const windowFor = (at) => {
            const radius = Math.ceil(layout.center / stride()) + 3;
            const visible = [];
            for (let i = Math.max(1, Math.floor(at.position) - radius); i <= Math.min(total, Math.ceil(at.position) + radius); i++) {
                const item = filmstripItem(layout, at, thumbnail(i));
                if (item.x < layout.center * 2 && item.x + item.width > 0)
                    visible.push(i);
            }
            return {
                first: Math.max(1, (visible[0] ?? Math.round(at.position)) - 5),
                last: Math.min(total, (visible.at(-1) ?? Math.round(at.position)) + 5),
            };
        };
        const sameItem = (a, b) => b &&
            a.position === b.position &&
            a.imageId === b.imageId &&
            a.title === b.title &&
            a.fullWidth === b.fullWidth &&
            a.x === b.x &&
            a.y === b.y &&
            a.width === b.width &&
            a.opacity === b.opacity;
        const publish = (at) => {
            const items = snapshot.visible ? filmstripItems({ layout, pose: at }) : [];
            if (items.length === snapshot.items.length &&
                items.every((item, i) => sameItem(item, snapshot.items[i])))
                return false;
            snapshot = { ...snapshot, items };
            return true;
        };
        const cover = (at, other, refresh = false) => {
            const a = windowFor(at), b = other ? windowFor(other) : a;
            const first = Math.min(a.first, b.first), last = Math.max(a.last, b.last);
            if (!refresh &&
                layout.items[0]?.position === first &&
                layout.items.at(-1)?.position === last)
                return false;
            const items = [];
            if (snapshot.visible)
                for (let i = first; i <= last; i++) {
                    const item = thumbnail(i);
                    // Decoded dimensions can precede metadata; keep the outgoing crop intact.
                    const fullWidth = Math.max(item.fullWidth, ...[...at.shapes, ...(other?.shapes ?? [])]
                        .filter((s) => s.position === i)
                        .map((s) => s.expansion + layout.height * 0.75));
                    items.push(fullWidth === item.fullWidth ? item : { ...item, fullWidth });
                }
            if (items.length === layout.items.length &&
                items.every((item, i) => {
                    const old = layout.items[i];
                    return (old &&
                        item.position === old.position &&
                        item.imageId === old.imageId &&
                        item.title === old.title &&
                        item.fullWidth === old.fullWidth);
                }))
                return false;
            layout = { ...layout, items };
            return true;
        };
        const cancel = () => {
            generation++;
            if (raf !== null)
                boundary?.cancelFrame(raf);
            raf = null;
            motion?.native?.cancel();
            motion = null;
            touch?.inertia?.native?.cancel();
            if (touch?.inertia)
                touch.inertia.native = undefined;
        };
        const complete = () => {
            const callback = done;
            done = null;
            snapping = false;
            callback?.();
        };
        const finish = (notify = true) => {
            cancel();
            cover(destination);
            paint(destination);
            const updated = publish(destination);
            complete();
            if (notify && updated)
                changed();
        };
        const takeMotion = () => {
            if (motion?.native)
                pose = mixFilmstrip(motion.from, motion.to, filmstripProgress(motion.native.currentTime()));
            cancel();
        };
        const startMotion = (from, to) => {
            const identity = generation;
            const state = { from, to, started: now() };
            motion = state;
            paint(from);
            const step = () => {
                raf = null;
                if (stopped || generation !== identity)
                    return;
                const elapsed = now() - state.started;
                if (elapsed >= filmstripDuration) {
                    finish();
                    return;
                }
                paint(mixFilmstrip(from, to, filmstripProgress(elapsed)));
                raf = boundary?.requestFrame(step) ?? null;
            };
            if (target?.animate)
                try {
                    const native = target.animate({
                        layout,
                        frames: [
                            { offset: 0, pose: from },
                            { offset: 1, pose: to },
                        ],
                        duration: filmstripDuration,
                        easing: filmstripEasing,
                    }, () => {
                        if (generation === identity && !stopped)
                            finish();
                    });
                    if (generation !== identity)
                        native.cancel();
                    else {
                        state.native = native;
                        native.onFailure?.((elapsed) => {
                            if (generation !== identity || stopped)
                                return;
                            state.native = undefined;
                            state.started = now() - elapsed;
                            paint(mixFilmstrip(from, to, filmstripProgress(elapsed)));
                            raf = boundary?.requestFrame(step) ?? null;
                        });
                    }
                    return;
                }
                catch {
                    /* The same trajectory runs on the frame scheduler. */
                }
            raf = boundary?.requestFrame(step) ?? null;
        };
        const nearest = (coordinate) => Math.abs(coordinate - position) <= 0.5 ? position : Math.round(coordinate);
        const touchPose = (coordinate, time = now()) => {
            if (!touch)
                return pose;
            const progress = boundary?.reducedMotion()
                ? 1
                : filmstripProgress(time - touch.started);
            return {
                ...mixFilmstrip(touch.origin, { position: touch.origin.position, shapes: [], muted: true }, progress),
                position: coordinate,
            };
        };
        const presentTouch = (time, refresh = false) => {
            if (!touch)
                return;
            const clock = touch.inertia?.native;
            const elapsedTime = time ??
                (clock && touch.inertia
                    ? touch.inertia.started + clock.currentTime()
                    : now());
            const next = touch.inertia?.plan
                ? sampleFilmstrip(touch.inertia.plan, (elapsedTime - touch.inertia.started) / touch.inertia.duration)
                : touchPose(touch.coordinate, elapsedTime);
            const first = layout.items[0]?.position;
            const last = layout.items.at(-1)?.position;
            cover(next, undefined, refresh);
            const windowChanged = first !== layout.items[0]?.position ||
                last !== layout.items.at(-1)?.position;
            paint(next);
            publish(next);
            if (windowChanged)
                changed();
        };
        const snapTouch = (callback) => {
            if (!touch) {
                callback?.();
                return;
            }
            cancel();
            touch = null;
            snapping = true;
            done = callback ?? null;
            destination = { position: Number.NaN, shapes: [] };
            changed();
        };
        const inertiaCoordinate = (inertia, elapsed) => inertia.plan
            ? sampleFilmstrip(inertia.plan, elapsed / inertia.duration).position
            : inertia.from +
                (inertia.velocity / 3) *
                    (1 - Math.exp((-3 * Math.min(elapsed, inertia.duration)) / 1000));
        const queueTouch = () => {
            if (!boundary || raf !== null)
                return;
            const identity = generation;
            raf = boundary.requestFrame(() => {
                raf = null;
                if (stopped || generation !== identity || !touch)
                    return;
                const inertia = touch.inertia;
                if (inertia) {
                    const elapsed = inertia.native?.currentTime() ?? now() - inertia.started;
                    touch.coordinate = inertiaCoordinate(inertia, elapsed);
                    const next = elapsed >= inertia.duration
                        ? inertia.destination
                        : nearest(touch.coordinate);
                    if (next !== position)
                        touch.select(next);
                    presentTouch(inertia.started + elapsed);
                    if (elapsed >= inertia.duration) {
                        const callback = done;
                        done = null;
                        snapTouch(callback ?? undefined);
                        return;
                    }
                }
                else
                    presentTouch();
                if (touch?.inertia ||
                    (touch && now() - touch.started < filmstripDuration))
                    queueTouch();
            });
        };
        const takeTouch = () => {
            if (!touch)
                return;
            const inertia = touch.inertia;
            if (inertia) {
                const elapsed = inertia.native?.currentTime() ?? now() - inertia.started;
                touch.coordinate = inertiaCoordinate(inertia, elapsed);
                const next = elapsed >= inertia.duration
                    ? inertia.destination
                    : nearest(touch.coordinate);
                if (next !== position)
                    touch.select(next);
                presentTouch(inertia.started + elapsed);
            }
            cancel();
            touch.inertia = undefined;
        };
        const sharedPose = (delta) => {
            if (!shared)
                return pose;
            const state = shared;
            const map = (step) => ((((state.origin - 1 + step) % state.total) + state.total) %
                state.total) +
                1;
            const low = Math.floor(delta), high = Math.ceil(delta);
            if (Math.floor((state.origin - 1 + low) / state.total) !==
                Math.floor((state.origin - 1 + high) / state.total))
                return selected(position);
            return mixFilmstrip(low === 0 ? state.start : selected(map(low)), high === 0 ? state.start : selected(map(high)), delta - low);
        };
        const unsubscribe = boundary?.subscribeInterruption?.(() => finish());
        return {
            getSnapshot: () => snapshot,
            holdTouch() {
                done = null;
                if (!touch)
                    return null;
                takeTouch();
                touch.origin = pose;
                touch.started = now();
                return touch.coordinate;
            },
            beginTouch(select) {
                takeMotion();
                done = null;
                snapping = false;
                touch = {
                    coordinate: pose.position,
                    origin: pose,
                    started: now(),
                    select,
                };
                queueTouch();
                return touch.coordinate;
            },
            dragTouch(coordinate) {
                if (!touch)
                    return coordinate;
                touch.coordinate = Math.max(1, Math.min(total, coordinate));
                const next = nearest(touch.coordinate);
                if (next !== position)
                    touch.select(next);
                queueTouch();
                return touch.coordinate;
            },
            endTouch(settleImmediately = false) {
                if (!touch && !snapping)
                    return false;
                if (!touch)
                    finish();
                else {
                    takeTouch();
                    const callback = done;
                    done = null;
                    immediate = settleImmediately;
                    snapTouch(callback ?? undefined);
                    immediate = false;
                }
                return true;
            },
            releaseTouch(velocity, callback) {
                if (!touch) {
                    if (snapping)
                        done = callback;
                    else
                        callback();
                    return;
                }
                const prediction = Math.max(1, Math.min(total, touch.coordinate + velocity / 3));
                const finalPosition = Math.abs((prediction % 1) - 0.5) < 1e-9 &&
                    Math.abs(prediction - position) > 0.5
                    ? velocity > 0
                        ? Math.floor(prediction)
                        : Math.ceil(prediction)
                    : nearest(prediction);
                if (!boundary ||
                    boundary.reducedMotion() ||
                    !velocity ||
                    finalPosition === position) {
                    snapTouch(callback);
                    return;
                }
                const edge = finalPosition - Math.sign(velocity) * 0.5;
                const duration = Math.max(0, (-Math.log(1 - ((edge - touch.coordinate) * 3) / velocity) / 3) * 1000);
                const inertia = {
                    from: touch.coordinate,
                    velocity,
                    duration,
                    destination: finalPosition,
                    started: now(),
                };
                touch.inertia = inertia;
                done = callback;
                if (target?.animate && duration > 0) {
                    const state = touch, identity = generation;
                    const frames = [];
                    for (let time = 0; time < duration; time += 8)
                        frames.push({
                            offset: time / duration,
                            pose: touchPose(inertiaCoordinate(inertia, time), inertia.started + time),
                        });
                    frames.push({
                        offset: 1,
                        pose: touchPose(inertiaCoordinate(inertia, duration), inertia.started + duration),
                    });
                    inertia.plan = { layout, frames, duration, easing: "linear" };
                    try {
                        inertia.native = target.animate(inertia.plan, () => {
                            if (generation !== identity || touch !== state)
                                return;
                            state.coordinate = inertiaCoordinate(inertia, duration);
                            if (position !== finalPosition)
                                state.select(finalPosition);
                            presentTouch(inertia.started + duration);
                            const callback = done;
                            done = null;
                            snapTouch(callback ?? undefined);
                        });
                        inertia.native.onFailure?.((elapsed) => {
                            if (generation !== identity || touch !== state)
                                return;
                            inertia.native = undefined;
                            inertia.started = now() - elapsed;
                            state.coordinate = inertiaCoordinate(inertia, elapsed);
                            presentTouch(inertia.started + elapsed);
                            queueTouch();
                        });
                    }
                    catch {
                        /* Touch tracking already owns the frame fallback. */
                    }
                }
                queueTouch();
            },
            beginShared(origin, count) {
                takeMotion();
                shared = { origin, total: count, start: pose, delta: 0 };
            },
            retargetShared(nextPosition, count, direction) {
                if (!shared)
                    return;
                shared.total = count;
                if (snapshot.visible && (nextPosition - position) * direction < 0) {
                    const next = selected(nextPosition);
                    cover(next);
                    paint(next);
                }
                position = nextPosition;
                destination = selected(position);
                publish(pose);
            },
            presentShared(delta) {
                if (!shared)
                    return;
                shared.delta = delta;
                if (!snapshot.visible)
                    return;
                const next = sharedPose(delta), updated = cover(next);
                paint(next);
                if (updated) {
                    publish(next);
                    changed();
                }
            },
            animateShared(spring, callback) {
                if (!shared || !target?.animate)
                    throw new Error("Shared filmstrip animations are unavailable.");
                const values = [spring.low];
                for (let value = Math.floor(spring.low) + 1; value < spring.high; value++)
                    values.push(value);
                values.push(spring.high);
                return target.animate({
                    layout,
                    duration: spring.duration,
                    easing: spring.easing,
                    frames: values.map((value, i) => ({
                        offset: spring.high === spring.low
                            ? i
                            : (value - spring.low) / (spring.high - spring.low),
                        pose: sharedPose(value),
                    })),
                }, callback);
            },
            endShared() {
                shared = null;
                destination = selected(position);
                finish(false);
            },
            attach(display) {
                target = display;
                paint(pose);
                return () => {
                    if (target === display) {
                        finish(false);
                        target = null;
                    }
                };
            },
            update(nextPosition, count, width, wide, visible, images, animate = true, currentDimensions = null) {
                if (stopped)
                    return snapshot;
                const shown = visible && count > 1 && width > 0;
                if (shared && snapshot.visible === shown)
                    return snapshot;
                total = count;
                imageAt = images;
                dimensions = currentDimensions;
                // Shared swipes retarget selection before refreshing media dimensions.
                // Keep the cached dimensions attached to the image they describe.
                dimensionsPosition = nextPosition;
                const previousPosition = position;
                position = nextPosition;
                const height = wide ? 56 : 46;
                const resized = layout.center !== width / 2 ||
                    layout.height !== height ||
                    snapshot.visible !== shown;
                if (resized) {
                    takeMotion();
                    layout = {
                        ...layout,
                        center: width / 2,
                        height,
                        gap: wide ? 8 : 6,
                        lift: wide ? 8 : 6,
                    };
                    snapshot = {
                        ...snapshot,
                        ...layout,
                        visible: shown,
                        bottom: wide ? 15 : 12,
                        items: snapshot.items,
                    };
                }
                if (touch && shown && !resized) {
                    presentTouch(undefined, true);
                    return snapshot;
                }
                if (touch && resized) {
                    cancel();
                    touch = null;
                    complete();
                }
                const next = selected(position);
                const same = destination.position === next.position &&
                    destination.shapes[0]?.expansion === next.shapes[0]?.expansion;
                if (same && !resized) {
                    if (cover(destination, motion?.from, true)) {
                        publish(destination);
                        paint(pose);
                    }
                    return snapshot;
                }
                takeMotion();
                destination = next;
                if (!animate ||
                    immediate ||
                    resized ||
                    !layout.items.length ||
                    !shown ||
                    !target ||
                    !boundary ||
                    boundary.reducedMotion() ||
                    Math.abs(position - previousPosition) * stride() > width) {
                    cover(next, undefined, true);
                    paint(next);
                    publish(next);
                    complete();
                    return snapshot;
                }
                // The prototype retains only the incoming and strongest outgoing shape.
                const outgoing = pose.shapes
                    .filter((shape) => shape.position !== position)
                    .sort((a, b) => b.weight - a.weight)[0];
                const from = {
                    ...pose,
                    shapes: pose.shapes.filter((shape) => shape.position === position || shape === outgoing),
                };
                cover(next, from, true);
                publish(next);
                startMotion(from, next);
                return snapshot;
            },
            dispose() {
                if (stopped)
                    return;
                stopped = true;
                cancel();
                touch = null;
                shared = null;
                done = null;
                unsubscribe?.();
                layout = { ...layout, items: [] };
                paint({ position, shapes: [] });
                target = null;
                snapshot = { ...snapshot, visible: false, items: [] };
            },
        };
    }

    /** Owns touch recognition, wheel accumulation and the originals idle gate. */
    function createFilmstripInput(options) {
        let remainder = 0;
        let timer;
        let pointer = null;
        const now = () => options.boundary?.now() ?? Date.now();
        const resume = () => {
            if (timer !== undefined)
                clearTimeout(timer);
            timer = setTimeout(() => {
                timer = undefined;
                options.pauseOriginals(false);
            }, 251);
        };
        return {
            active: () => pointer !== null,
            discard(immediate = false) {
                remainder = 0;
                const ended = options.endTouch(immediate);
                if (pointer || ended) {
                    pointer = null;
                    resume();
                }
            },
            dispose() {
                if (timer !== undefined)
                    clearTimeout(timer);
                timer = undefined;
                remainder = 0;
                pointer = null;
            },
            handle(event) {
                if (event.type !== "wheel") {
                    if (event.type === "consume")
                        return "ignored";
                    if (event.type === "interrupt" ||
                        event.type === "pointercancel" ||
                        event.type === "lostpointercapture") {
                        if (event.type !== "interrupt" &&
                            (!pointer || pointer.id !== event.pointerId))
                            return "ignored";
                        const hadPointer = pointer !== null;
                        pointer = null;
                        if (!options.endTouch(true) && !hadPointer)
                            return "ignored";
                        resume();
                        return "accepted";
                    }
                    if (event.pointerType !== "touch")
                        return "ignored";
                    if (![event.x, event.y].every(Number.isFinite))
                        return "invalid";
                    if (event.type === "pointerdown") {
                        if (pointer)
                            return "ignored";
                        remainder = 0;
                        if (timer !== undefined)
                            clearTimeout(timer);
                        timer = undefined;
                        const coordinate = options.holdTouch();
                        pointer = {
                            id: event.pointerId,
                            x: event.x,
                            y: event.y,
                            origin: coordinate ?? 0,
                            resumed: coordinate !== null,
                            dragging: false,
                            lastX: event.x,
                            lastTime: now(),
                            velocity: 0,
                        };
                        return "accepted";
                    }
                    if (!pointer || pointer.id !== event.pointerId)
                        return "ignored";
                    if (event.type === "pointerup") {
                        const released = pointer;
                        pointer = null;
                        if (released.dragging || released.resumed)
                            options.releaseTouch(!released.dragging || now() - released.lastTime > 100
                                ? 0
                                : released.velocity, resume);
                        else
                            options.releaseTouch(0, resume);
                        return "accepted";
                    }
                    const delta = event.x - pointer.x;
                    const movement = pointer.dragging ? event.x - pointer.lastX : delta;
                    const elapsed = now() - pointer.lastTime;
                    if (elapsed > 0)
                        pointer.velocity =
                            (-(event.x - pointer.lastX) / options.stride() / elapsed) * 1000;
                    pointer.lastX = event.x;
                    pointer.lastTime = now();
                    if (!pointer.dragging &&
                        Math.abs(delta) >= 8 &&
                        Math.abs(delta) >= Math.abs(event.y - pointer.y) * 1.2) {
                        pointer.dragging = true;
                        options.pauseOriginals(true);
                        if (!pointer.resumed)
                            pointer.origin = options.beginTouch();
                    }
                    if (pointer.dragging)
                        pointer.origin = options.dragTouch(pointer.origin - movement / options.stride());
                    return "accepted";
                }
                if (pointer)
                    return "ignored";
                if (event.ctrlKey || event.metaKey) {
                    remainder = 0;
                    return "ignored";
                }
                if (![event.deltaX, event.deltaY].every(Number.isFinite))
                    return "invalid";
                const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
                const raw = horizontal ? event.deltaX : event.deltaY;
                const legacy = horizontal ? event.wheelDeltaX : event.wheelDeltaY;
                if (!raw)
                    return "ignored";
                options.endTouch();
                options.pauseOriginals(true);
                resume();
                let steps;
                if (event.deltaMode === 0 &&
                    legacy !== undefined &&
                    Number.isFinite(legacy) &&
                    legacy !== 0 &&
                    legacy % 120 === 0 &&
                    Math.sign(legacy) === -Math.sign(raw) &&
                    Math.abs(Math.abs(legacy) - Math.abs(raw)) > 1) {
                    // Chrome exposes discrete notches in 120-unit legacy deltas, but its
                    // precision touchpad deltas mirror CSS pixels instead of notch units.
                    remainder = 0;
                    steps = -legacy / 120;
                }
                else if (event.deltaMode === 1) {
                    remainder = 0;
                    steps = Math.sign(raw);
                }
                else {
                    const delta = raw * (event.deltaMode === 2 ? options.width() : 1);
                    if (Math.sign(delta) !== Math.sign(remainder))
                        remainder = 0;
                    remainder += delta;
                    steps = Math.trunc(remainder / 80);
                    remainder -= steps * 80;
                }
                if (!Number.isSafeInteger(steps))
                    return "invalid";
                if (steps)
                    options.select(steps > 0 ? "next" : "previous", Math.abs(steps));
                return "accepted";
            },
        };
    }

    function createImageInput(options) {
        let pointer = null;
        let suppressActivation = false;
        let second = null;
        let pinch = null;
        const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
        const midpoint = (a, b) => ({
            x: (a.x + b.x) / 2,
            y: (a.y + b.y) / 2,
        });
        let inertiaGeneration = 0;
        let presentationGeneration = 0;
        let inertiaFrame = null;
        let frame = null;
        const present = () => {
            if (frame !== null)
                return;
            if (!options.boundary) {
                options.present();
                return;
            }
            const identity = ++presentationGeneration;
            frame = options.boundary.requestFrame(() => {
                if (identity !== presentationGeneration)
                    return;
                frame = null;
                options.present();
            });
        };
        const flush = () => {
            if (frame === null)
                return;
            options.boundary?.cancelFrame(frame);
            presentationGeneration++;
            frame = null;
            options.present();
        };
        let tap = null;
        let timer;
        const now = () => options.boundary?.now() ?? performance.now();
        const clearTap = () => {
            clearTimeout(timer);
            timer = undefined;
            tap = null;
        };
        let samples = [];
        const sample = (point) => {
            const value = { ...point, time: now() };
            if (samples.at(-1)?.time === value.time)
                samples[samples.length - 1] = value;
            else
                samples.push(value);
            while (samples.length > 2 &&
                ((samples[0]?.time ?? 0) < value.time - 90 || samples.length > 16))
                samples.shift();
        };
        const stopInertia = () => {
            inertiaGeneration++;
            if (inertiaFrame !== null)
                options.boundary?.cancelFrame(inertiaFrame);
            inertiaFrame = null;
        };
        const startInertia = () => {
            const first = samples[0];
            const last = samples.at(-1);
            const boundary = options.boundary;
            if (!boundary ||
                boundary.reducedMotion() ||
                !first ||
                !last ||
                last.time - first.time < 8 ||
                last.time - first.time > 90)
                return;
            let vx = (last.x - first.x) / ((last.time - first.time) / 1000);
            let vy = (last.y - first.y) / ((last.time - first.time) / 1000);
            let time = now();
            const identity = ++inertiaGeneration;
            const step = () => {
                if (identity !== inertiaGeneration)
                    return;
                inertiaFrame = null;
                const elapsed = Math.max(0, (now() - time) / 1000);
                time = now();
                const decay = Math.exp(-3 * elapsed);
                const offset = options.pose()?.offset;
                if (!offset)
                    return;
                const proposed = {
                    x: offset.x + (vx * (1 - decay)) / 3,
                    y: offset.y + (vy * (1 - decay)) / 3,
                };
                options.pan(proposed);
                const reached = options.pose()?.offset;
                vx = reached && Math.abs(reached.x - proposed.x) < 1e-6 ? vx * decay : 0;
                vy = reached && Math.abs(reached.y - proposed.y) < 1e-6 ? vy * decay : 0;
                options.present();
                if (Math.hypot(vx, vy) >= 2)
                    inertiaFrame = boundary.requestFrame(step);
                else
                    options.publish();
            };
            if (Math.hypot(vx, vy) >= 2)
                inertiaFrame = boundary.requestFrame(step);
        };
        const interrupt = (interruptOptions = {}) => {
            flush();
            stopInertia();
            clearTap();
            pointer = null;
            second = null;
            pinch = null;
            samples = [];
            options.swipe?.interrupt();
            options.information?.interrupt();
            options.pullDown?.interrupt();
            if (interruptOptions.settleImageMotion !== false)
                options.settle();
            options.publish();
        };
        const unsubscribe = options.boundary?.subscribeInterruption?.(interrupt);
        return {
            interrupt,
            busy: () => pointer !== null ||
                inertiaFrame !== null ||
                !!options.swipe?.busy() ||
                !!options.pullDown?.busy(),
            handle(input) {
                if (input.type === "consume") {
                    clearTap();
                    if (pointer)
                        return "ignored";
                    suppressActivation = false;
                    stopInertia();
                    return "accepted";
                }
                if (input.type === "interrupt") {
                    interrupt();
                    suppressActivation = true;
                    return "accepted";
                }
                if (input.type === "pointercancel" ||
                    input.type === "lostpointercapture") {
                    if (!pointer ||
                        (pointer.id !== input.pointerId && second?.id !== input.pointerId))
                        return "ignored";
                    interrupt();
                    suppressActivation = true;
                    return "accepted";
                }
                if (![input.x, input.y].every(Number.isFinite))
                    return "invalid";
                if (input.type === "wheel") {
                    if (pointer || options.swipe?.busy() || options.pullDown?.busy())
                        return "ignored";
                    clearTap();
                    stopInertia();
                    return options.wheel(input);
                }
                if (input.type === "pointerdown") {
                    if ((options.swipe?.busy() || options.pullDown?.busy()) &&
                        input.pointerType !== "touch")
                        return "ignored";
                    if (input.button !== undefined && input.button !== 0)
                        return "ignored";
                    if (pointer) {
                        const pose = options.pose();
                        if (pointer.type !== "touch" ||
                            input.pointerType !== "touch" ||
                            pointer.id === input.pointerId ||
                            second ||
                            pointer.swiping ||
                            pointer.information ||
                            pointer.closing ||
                            pointer.closeTakeover ||
                            pointer.takeover)
                            return "ignored";
                        flush();
                        clearTap();
                        pointer.dragging = "free";
                        suppressActivation = true;
                        second = { id: input.pointerId, latest: { x: input.x, y: input.y } };
                        pinch = pose
                            ? {
                                from: pose,
                                distance: Math.max(1, distance(pointer.latest, second.latest)),
                                anchor: midpoint(pointer.latest, second.latest),
                            }
                            : null;
                        if (pinch) {
                            options.pinch(pinch.from, pinch.from.zoom, pinch.anchor, {
                                x: 0,
                                y: 0,
                            });
                            options.publish();
                        }
                        return "accepted";
                    }
                    stopInertia();
                    suppressActivation = false;
                    options.settle();
                    samples = [];
                    sample(input);
                    pointer = {
                        id: input.pointerId,
                        type: input.pointerType,
                        start: { x: input.x, y: input.y },
                        latest: { x: input.x, y: input.y },
                        offset: options.pose()?.offset ?? { x: 0, y: 0 },
                        dragging: false,
                        edges: input.pointerType === "touch" ? (options.edges?.() ?? null) : null,
                        swiping: false,
                        information: false,
                        closing: false,
                        verticalEligible: input.pointerType === "touch" && !!options.information?.eligible(),
                        takeover: input.pointerType === "touch" && !!options.swipe?.busy(),
                        closeTakeover: input.pointerType === "touch" && !!options.pullDown?.busy(),
                        swipeDirection: 0,
                    };
                    return "accepted";
                }
                if (!pointer ||
                    (pointer.id !== input.pointerId && second?.id !== input.pointerId))
                    return "ignored";
                if (second) {
                    if (input.pointerId === pointer.id)
                        pointer.latest = { x: input.x, y: input.y };
                    else
                        second.latest = { x: input.x, y: input.y };
                    if (pinch) {
                        const anchor = midpoint(pointer.latest, second.latest);
                        options.pinch(pinch.from, (pinch.from.zoom * distance(pointer.latest, second.latest)) /
                            pinch.distance, pinch.anchor, { x: anchor.x - pinch.anchor.x, y: anchor.y - pinch.anchor.y });
                        present();
                    }
                    if (input.type === "pointerup") {
                        const remaining = input.pointerId === pointer.id ? second : pointer;
                        flush();
                        pointer = {
                            id: remaining.id,
                            type: "touch",
                            start: remaining.latest,
                            latest: remaining.latest,
                            offset: options.pose()?.offset ?? { x: 0, y: 0 },
                            dragging: "free",
                            edges: null,
                            swiping: false,
                            information: false,
                            closing: false,
                            verticalEligible: false,
                            takeover: false,
                            closeTakeover: false,
                            swipeDirection: 0,
                        };
                        second = null;
                        pinch = null;
                        samples = [];
                        sample(remaining.latest);
                        options.publish();
                    }
                    return "accepted";
                }
                sample(input);
                pointer.latest = { x: input.x, y: input.y };
                const dx = input.x - pointer.start.x;
                const dy = input.y - pointer.start.y;
                if (!pointer.dragging && Math.hypot(dx, dy) >= 8) {
                    suppressActivation = true;
                    const x = Math.abs(dx);
                    const y = Math.abs(dy);
                    pointer.dragging =
                        x >= y * 1.2
                            ? "x"
                            : y >= x * 1.2
                                ? "y"
                                : Math.hypot(dx, dy) >= 16
                                    ? x >= y
                                        ? "x"
                                        : "y"
                                    : false;
                    if (pointer.dragging)
                        clearTap();
                }
                const firstSample = samples[0];
                const lastSample = samples.at(-1);
                const velocity = firstSample &&
                    lastSample &&
                    lastSample.time - firstSample.time >= 8 &&
                    lastSample.time - firstSample.time <= 90
                    ? (lastSample.x - firstSample.x) /
                        ((lastSample.time - firstSample.time) / 1000)
                    : 0;
                const velocityY = firstSample &&
                    lastSample &&
                    lastSample.time - firstSample.time >= 8 &&
                    lastSample.time - firstSample.time <= 90
                    ? (lastSample.y - firstSample.y) /
                        ((lastSample.time - firstSample.time) / 1000)
                    : 0;
                if (pointer.dragging === "y" &&
                    !pointer.information &&
                    !pointer.closing &&
                    pointer.verticalEligible &&
                    dy < 0 &&
                    !pointer.closeTakeover &&
                    !pointer.takeover) {
                    pointer.information = true;
                    options.information?.begin();
                }
                if (pointer.dragging === "y" &&
                    !pointer.information &&
                    !pointer.closing &&
                    pointer.verticalEligible &&
                    (dy > 0 || pointer.closeTakeover) &&
                    !pointer.takeover) {
                    pointer.closing = true;
                    options.pullDown?.begin();
                }
                if (pointer.dragging === "x" &&
                    !pointer.swiping &&
                    !pointer.closeTakeover &&
                    pointer.edges &&
                    (pointer.takeover ||
                        (dx < 0 ? pointer.edges.next : pointer.edges.previous))) {
                    pointer.swiping = true;
                    pointer.swipeDirection = Math.sign(dx);
                    options.swipe?.begin();
                }
                if (pointer.closing) {
                    const height = options.pullDown?.height() ?? 1;
                    options.pullDown?.move(dy / height, velocityY / height);
                }
                else if (pointer.information) {
                    const height = options.information?.height() ?? 1;
                    options.information?.move(-dy / height, -velocityY / height);
                }
                else if (pointer.swiping && pointer.edges) {
                    const allowed = pointer.takeover || dx * pointer.swipeDirection >= 0;
                    options.swipe?.move(allowed ? dx / pointer.edges.width : 0, allowed ? velocity / pointer.edges.width : 0);
                    if (!allowed) {
                        options.pan({ x: pointer.offset.x + dx, y: pointer.offset.y + dy });
                        present();
                    }
                }
                else if (pointer.dragging &&
                    !pointer.takeover &&
                    !pointer.closeTakeover) {
                    options.pan({ x: pointer.offset.x + dx, y: pointer.offset.y + dy });
                    present();
                }
                if (!pointer || input.type !== "pointerup")
                    return "accepted";
                const dragged = pointer.dragging;
                const touch = pointer.type === "touch";
                const swiping = pointer.swiping;
                const information = pointer.information;
                const closing = pointer.closing;
                const takeover = pointer.takeover;
                const closeTakeover = pointer.closeTakeover;
                const width = pointer.edges?.width ?? 1;
                const releaseVelocity = !takeover && dx * pointer.swipeDirection < 0 ? 0 : velocity;
                pointer = null;
                if (closing) {
                    flush();
                    options.pullDown?.release(velocityY / (options.pullDown.height() || 1));
                    options.publish();
                    return "accepted";
                }
                if (information) {
                    flush();
                    options.information?.release(-velocityY / (options.information.height() || 1));
                    options.publish();
                    return "accepted";
                }
                if (swiping) {
                    flush();
                    options.swipe?.release(releaseVelocity / width);
                    options.publish();
                    return "accepted";
                }
                if (takeover || closeTakeover) {
                    clearTap();
                    return "accepted";
                }
                if (dragged) {
                    flush();
                    if (touch)
                        startInertia();
                    options.publish();
                    return "accepted";
                }
                if (tap &&
                    now() - tap.time <= 300 &&
                    Math.hypot(input.x - tap.x, input.y - tap.y) <= 24) {
                    clearTap();
                    options.doubleTap(input);
                    return "accepted";
                }
                clearTap();
                tap = { x: input.x, y: input.y, time: now() };
                timer = setTimeout(() => {
                    clearTap();
                    options.singleTap();
                }, 300);
                return "accepted";
            },
            allowCommand() {
                if (pointer || options.swipe?.busy() || options.pullDown?.busy())
                    return false;
                stopInertia();
                clearTap();
                return true;
            },
            allowActivation: () => !suppressActivation,
            dispose() {
                presentationGeneration++;
                unsubscribe?.();
                stopInertia();
                pointer = null;
                second = null;
                pinch = null;
                samples = [];
                clearTap();
                if (frame !== null)
                    options.boundary?.cancelFrame(frame);
                frame = null;
            },
        };
    }

    function createImageMotion(boundary, changed = () => { }) {
        let target = null;
        let committed = null;
        let rendered = null;
        let frame = null;
        let stopped = false;
        let generation = 0;
        let native = null;
        const interpolate = (from, to, time) => {
            const progress = Math.min(1, Math.max(0, time / 180));
            const eased = 1 - (1 - progress) ** 3;
            const between = (a, b) => a + (b - a) * eased;
            return Object.freeze({
                width: to.width,
                height: to.height,
                zoom: between(from.zoom, to.zoom),
                rotation: between(from.rotation, to.rotation),
                offset: Object.freeze({
                    x: between(from.offset.x, to.offset.x),
                    y: between(from.offset.y, to.offset.y),
                }),
            });
        };
        const paint = (pose) => {
            rendered = pose;
            target?.render(pose);
        };
        const cancel = () => {
            generation++;
            if (frame !== null)
                boundary?.cancelFrame(frame);
            frame = null;
            native?.animation.cancel();
            native = null;
        };
        const finish = () => {
            const active = frame !== null || native !== null;
            cancel();
            paint(committed);
            if (active)
                changed();
        };
        const unsubscribe = boundary?.subscribeInterruption?.(finish);
        return {
            busy: () => frame !== null || native !== null,
            attach(display) {
                finish();
                target = display;
                paint(committed);
                return () => {
                    if (target !== display)
                        return;
                    cancel();
                    target = null;
                };
            },
            present(pose, animate = false, snapPrevious = false) {
                if (stopped)
                    return;
                if (JSON.stringify(pose) === JSON.stringify(committed))
                    return;
                if (snapPrevious)
                    finish();
                else if (native)
                    paint(interpolate(native.from, native.to, native.animation.currentTime()));
                const from = rendered;
                const wasActive = frame !== null || native !== null;
                cancel();
                committed = pose;
                if (!animate ||
                    !from ||
                    !pose ||
                    !target ||
                    !boundary ||
                    boundary.reducedMotion()) {
                    paint(pose);
                    if (wasActive)
                        changed();
                    return;
                }
                const start = boundary.now();
                const identity = generation;
                if (target.animate) {
                    try {
                        const animation = target.animate(from, pose, () => {
                            if (stopped || identity !== generation)
                                return;
                            finish();
                        });
                        if (identity !== generation)
                            animation.cancel();
                        else {
                            native = { from, to: pose, animation };
                            changed();
                        }
                        return;
                    }
                    catch {
                        paint(from);
                    }
                }
                const step = () => {
                    if (stopped || identity !== generation)
                        return;
                    frame = null;
                    const progress = Math.min(1, Math.max(0, (boundary.now() - start) / 180));
                    paint(interpolate(from, pose, boundary.now() - start));
                    if (progress < 1)
                        frame = boundary.requestFrame(step);
                    else
                        changed();
                };
                frame = boundary.requestFrame(step);
                changed();
            },
            settle: finish,
            dispose() {
                if (stopped)
                    return;
                finish();
                stopped = true;
                unsubscribe?.();
                target = null;
            },
        };
    }

    /** A critically damped trajectory in seconds and progress units per second. */
    function createSpring(from, to, velocity) {
        const omega = 18;
        const aim = to + (to - from) * 0.012;
        const offset = from - aim;
        const coefficient = velocity + omega * offset;
        const value = (seconds) => ({
            position: aim + (offset + coefficient * seconds) * Math.exp(-omega * seconds),
            velocity: (velocity - omega * coefficient * seconds) * Math.exp(-omega * seconds),
        });
        const direction = Math.sign(to - from);
        let seconds = 0;
        if (direction || velocity) {
            for (seconds = 0.002; seconds < 3; seconds += 0.002) {
                const point = value(seconds);
                if (direction && (point.position - to) * direction >= 0) {
                    let low = seconds - 0.002;
                    let high = seconds;
                    for (let index = 0; index < 32; index++) {
                        const middle = (low + high) / 2;
                        if ((value(middle).position - to) * direction >= 0)
                            high = middle;
                        else
                            low = middle;
                    }
                    seconds = high;
                    break;
                }
                if (!direction &&
                    Math.abs(point.position - to) < 0.00001 &&
                    Math.abs(point.velocity) < 0.0001)
                    break;
            }
        }
        const duration = seconds * 1000;
        const sample = (milliseconds) => milliseconds >= duration
            ? { position: to, velocity: 0 }
            : value(Math.max(0, milliseconds) / 1000);
        const points = [{ time: 0, position: from }];
        for (let time = 2; time < duration; time += 2)
            points.push({ time, position: sample(time).position });
        points.push({ time: duration, position: to });
        const low = Math.min(...points.map((point) => point.position));
        const high = Math.max(...points.map((point) => point.position));
        const range = high - low;
        const easing = range
            ? `linear(${points.map((point) => `${(point.position - low) / range} ${duration ? (point.time / duration) * 100 : 100}%`).join(", ")})`
            : "linear";
        return { duration, sample, low, high, easing };
    }
    /** The release rule shared by main-image swipes and drawer handles. */
    function chooseSwipe(delta, velocity) {
        if (Math.abs(delta) > 0.015 &&
            delta * velocity < 0 &&
            Math.abs(velocity) >= 0.2)
            return 0;
        if (Math.abs(velocity) >= 0.6)
            return Math.sign(velocity);
        return Math.abs(delta) >= 0.22 ? Math.sign(delta) : 0;
    }

    /** One displayed position and velocity, including native-timeline takeover. */
    function createProgressMotion(boundary, display, settled, 
    // Native samples let finite windows follow the display without repainting every frame.
    observed) {
        let point = { position: 0, velocity: 0 };
        let target = 0;
        let frame = null;
        let native = null;
        let generation = 0;
        let active = false;
        const paint = (next) => {
            point = next;
            display.render(point.position);
            observed?.(point.position);
        };
        const cancel = () => {
            generation++;
            if (frame !== null)
                boundary?.cancelFrame(frame);
            frame = null;
            native?.animation.cancel();
            native = null;
            active = false;
        };
        const take = () => {
            if (native)
                paint(native.spring.sample(native.animation.currentTime()));
            cancel();
            return { ...point };
        };
        const finish = (position = target) => {
            target = position;
            cancel();
            paint({ position: target, velocity: 0 });
            settled();
        };
        return {
            take,
            active: () => active,
            get: () => ({ ...point }),
            drag(position, velocity) {
                cancel();
                target = position;
                paint({ position, velocity });
            },
            settle(position, velocity) {
                take();
                target = position;
                const spring = createSpring(point.position, target, velocity);
                if (!boundary || boundary.reducedMotion() || !spring.duration) {
                    finish();
                    return;
                }
                active = true;
                const identity = generation;
                if (display.animate) {
                    try {
                        const animation = display.animate(spring, () => {
                            if (identity === generation)
                                finish();
                        });
                        if (identity !== generation)
                            animation.cancel();
                        else {
                            native = { spring, animation };
                            if (observed) {
                                const observe = () => {
                                    if (identity !== generation || !native)
                                        return;
                                    frame = null;
                                    point = spring.sample(animation.currentTime());
                                    observed(point.position);
                                    frame = boundary.requestFrame(observe);
                                };
                                frame = boundary.requestFrame(observe);
                            }
                        }
                        return;
                    }
                    catch {
                        display.render(point.position);
                    }
                }
                const start = boundary.now();
                const step = () => {
                    if (identity !== generation)
                        return;
                    frame = null;
                    const time = boundary.now() - start;
                    if (time >= spring.duration) {
                        finish();
                        return;
                    }
                    paint(spring.sample(time));
                    frame = boundary.requestFrame(step);
                };
                frame = boundary.requestFrame(step);
            },
            finish,
            dispose: cancel,
        };
    }

    function createPullDown(options) {
        let base = 0;
        let completed = null;
        let display = null;
        const motion = createProgressMotion(options.boundary, {
            render: (position) => display?.render(position),
            animate(spring, finish) {
                if (!display?.animate)
                    throw new Error("Close animations are unavailable.");
                return display.animate(spring, finish);
            },
        }, () => {
            const finish = completed;
            completed = null;
            finish?.();
        });
        let frame = null;
        let pending = null;
        let generation = 0;
        const flush = (discard = false) => {
            generation++;
            if (frame !== null)
                options.boundary?.cancelFrame(frame);
            frame = null;
            const point = pending;
            pending = null;
            if (point && !discard)
                motion.drag(point.position, point.velocity);
        };
        const unsubscribe = options.boundary?.subscribeInterruption?.(() => {
            if (completed)
                motion.finish(1);
        });
        return {
            hasDisplay: () => display !== null,
            busy: () => motion.active(),
            begin() {
                base = motion.take().position;
            },
            move(delta, velocity) {
                pending = { position: Math.max(0, Math.min(1, base + delta)), velocity };
                if (options.boundary?.reducedMotion() &&
                    pending.position * options.height() >= options.width() * 0.3) {
                    flush();
                    options.commit();
                    return;
                }
                if (!options.boundary) {
                    flush();
                    return;
                }
                if (frame !== null)
                    return;
                const identity = ++generation;
                frame = options.boundary.requestFrame(() => {
                    if (identity !== generation)
                        return;
                    frame = null;
                    flush();
                });
            },
            release(velocity) {
                flush();
                if (velocity >= -0.2 &&
                    motion.get().position * options.height() >= options.width() * 0.3)
                    options.commit();
                else
                    motion.settle(0, velocity);
            },
            interrupt() {
                flush(true);
                motion.finish(0);
            },
            exit(finish) {
                flush();
                completed = finish;
                motion.settle(1, motion.get().velocity);
            },
            attach(next) {
                display = next;
                next.render(motion.get().position);
                return () => {
                    if (display === next)
                        display = null;
                };
            },
            dispose() {
                unsubscribe?.();
                flush(true);
                completed = null;
                motion.dispose();
                display = null;
            },
        };
    }

    function isImageViewCommand(command) {
        return [
            "double-zoom",
            "zoom-in",
            "zoom-out",
            "reset-zoom",
            "actual-size",
            "set-view-mode",
            "set-rotation",
            "toggle-zoom-lock",
        ].includes(command.type);
    }
    function imagePanBounds(canvas, dimensions, pose) {
        const sideways = Math.abs(pose.rotation) % 180 === 90;
        const width = (sideways ? dimensions.height : dimensions.width) * pose.zoom;
        const height = (sideways ? dimensions.width : dimensions.height) * pose.zoom;
        return {
            height,
            x: Math.max(0, (width - canvas.width) / 2),
            y: Math.max(0, (height - canvas.height) / 2),
        };
    }
    function imageOffset({ canvas, dimensions, from, to, anchor = { x: 0, y: 0 }, translation = { x: 0, y: 0 }, }) {
        const angle = ((to.rotation - from.rotation) * Math.PI) / 180;
        const cosine = Math.round(Math.cos(angle));
        const sine = Math.round(Math.sin(angle));
        const ratio = to.zoom / from.zoom;
        const x = anchor.x - from.offset.x;
        const y = anchor.y - from.offset.y;
        const limit = imagePanBounds(canvas, dimensions, to);
        return Object.freeze({
            x: Math.max(-limit.x, Math.min(limit.x, anchor.x + translation.x - (x * cosine - y * sine) * ratio)) || 0,
            y: Math.max(-limit.y, Math.min(limit.y, anchor.y + translation.y - (x * sine + y * cosine) * ratio)) || 0,
        });
    }
    function createImageView() {
        let snapshot = Object.freeze({
            enabled: false,
            mode: "fit-window",
            rotation: 0,
            zoom: null,
            defaultZoom: null,
            minZoom: null,
            maxZoom: null,
            relativeZoom: 1,
            offset: Object.freeze({ x: 0, y: 0 }),
            locked: false,
            lockedZoom: null,
            feedback: null,
        });
        let retained = null;
        const clamp = (value, lower, upper) => Math.min(upper, Math.max(lower, value));
        function geometry({ canvas, media }) {
            const size = media.dimensions;
            if (!media.imageOperationsEnabled ||
                !size ||
                !canvas?.width ||
                !canvas.height)
                return null;
            const sideways = Math.abs(snapshot.rotation) === 90;
            const width = sideways ? size.height : size.width;
            const height = sideways ? size.width : size.height;
            const fit = Math.min(canvas.width / width, canvas.height / height);
            const lower = Math.min(fit, 1);
            const upper = Math.max(fit, 4);
            const base = {
                "fit-window": fit,
                "fit-width": canvas.width / width,
                "fit-height": canvas.height / height,
                original: 1,
            }[snapshot.mode];
            return { lower, upper, base: clamp(base, lower, upper) };
        }
        return {
            getSnapshot: () => snapshot,
            gestureEligibility({ canvas, media }) {
                let dimensions = media.dimensions;
                let pose = snapshot.zoom !== null ? { ...snapshot, zoom: snapshot.zoom } : null;
                if (canvas?.width && canvas.height && media.kind === "video") {
                    dimensions = media.mainImages.find((item) => item.url === media.url) ?? {
                        width: 3,
                        height: 4,
                    };
                    pose = {
                        zoom: Math.min(1, canvas.width / dimensions.width, canvas.height / dimensions.height),
                        rotation: 0,
                        offset: { x: 0, y: 0 },
                    };
                }
                const bounds = canvas && dimensions && pose
                    ? imagePanBounds(canvas, dimensions, pose)
                    : null;
                const width = canvas?.width ?? 0;
                return {
                    width,
                    vertical: !!canvas?.height && !!bounds && bounds.height <= canvas.height + 1e-6,
                    previous: width > 0 && (!bounds || bounds.x - (pose?.offset.x ?? 0) <= 10),
                    next: width > 0 && (!bounds || bounds.x + (pose?.offset.x ?? 0) <= 10),
                };
            },
            selectionPose(context) {
                const bounds = geometry(context);
                return bounds
                    ? {
                        zoom: clamp(snapshot.lockedZoom ?? bounds.base, bounds.lower, bounds.upper),
                        rotation: snapshot.rotation,
                        offset: { x: 0, y: 0 },
                    }
                    : null;
            },
            clearFeedback() {
                snapshot = Object.freeze({ ...snapshot, feedback: null });
                return snapshot;
            },
            update(context, reason = "media", previous = snapshot) {
                if (reason === "selection")
                    retained = null;
                else if (previous.enabled)
                    retained = previous;
                const prior = snapshot.enabled ? previous : (retained ?? previous);
                const bounds = geometry(context);
                const initializing = (!snapshot.enabled && retained === null) || reason === "selection";
                const requested = initializing
                    ? (snapshot.lockedZoom ?? bounds?.base ?? 1)
                    : (bounds?.base ?? 1) * prior.relativeZoom;
                const zoom = bounds ? clamp(requested, bounds.lower, bounds.upper) : null;
                snapshot = Object.freeze({
                    ...snapshot,
                    enabled: bounds !== null,
                    zoom,
                    relativeZoom: bounds && zoom !== null ? zoom / bounds.base : 1,
                    defaultZoom: bounds?.base ?? null,
                    minZoom: bounds?.lower ?? null,
                    maxZoom: bounds?.upper ?? null,
                    offset: initializing ||
                        zoom === null ||
                        !prior.zoom ||
                        !context.canvas ||
                        !context.media.dimensions
                        ? Object.freeze({ x: 0, y: 0 })
                        : imageOffset({
                            canvas: context.canvas,
                            dimensions: context.media.dimensions,
                            from: { ...prior, zoom: prior.zoom },
                            to: { zoom, rotation: snapshot.rotation },
                        }),
                    lockedZoom: snapshot.locked && reason === "geometry" && zoom !== null
                        ? zoom
                        : snapshot.lockedZoom,
                });
                return snapshot;
            },
            pinch(context, from, requested, anchor, translation) {
                const bounds = geometry(context);
                if (!bounds || !context.canvas || !context.media.dimensions)
                    return;
                const zoom = clamp(requested, bounds.lower, bounds.upper);
                const offset = imageOffset({
                    canvas: context.canvas,
                    dimensions: context.media.dimensions,
                    from,
                    to: { zoom, rotation: snapshot.rotation },
                    anchor,
                    translation,
                });
                snapshot = Object.freeze({
                    ...snapshot,
                    zoom,
                    relativeZoom: zoom / bounds.base,
                    lockedZoom: snapshot.locked && zoom !== snapshot.zoom
                        ? zoom
                        : snapshot.lockedZoom,
                    feedback: null,
                    offset,
                });
            },
            pan(context, offset) {
                if (!snapshot.zoom || !context.canvas || !context.media.dimensions)
                    return;
                snapshot = Object.freeze({
                    ...snapshot,
                    offset: imageOffset({
                        canvas: context.canvas,
                        dimensions: context.media.dimensions,
                        from: { ...snapshot, zoom: snapshot.zoom, offset },
                        to: { zoom: snapshot.zoom, rotation: snapshot.rotation },
                    }),
                });
            },
            dispatch(command, context) {
                const previous = snapshot;
                if (command.type === "toggle-zoom-lock") {
                    if (!snapshot.enabled && !snapshot.locked)
                        return "ignored";
                    snapshot = Object.freeze({
                        ...snapshot,
                        locked: !snapshot.locked,
                        lockedZoom: snapshot.locked ? null : snapshot.zoom,
                        feedback: Object.freeze({ type: "lock", locked: !snapshot.locked }),
                    });
                    return "accepted";
                }
                if (command.type === "set-rotation") {
                    if (![0, -90, 90, 180].includes(command.rotation))
                        return "invalid";
                    if (!snapshot.enabled)
                        return "ignored";
                    snapshot = Object.freeze({ ...snapshot, rotation: command.rotation });
                    this.update(context, "geometry", previous);
                    snapshot = Object.freeze({
                        ...snapshot,
                        feedback: Object.freeze({
                            type: "rotation",
                            rotation: command.rotation,
                        }),
                    });
                    return "accepted";
                }
                if (command.type === "set-view-mode") {
                    if (!["fit-window", "fit-width", "fit-height", "original"].includes(command.mode))
                        return "invalid";
                    if (command.mode === "original" && !snapshot.enabled)
                        return "ignored";
                    snapshot = Object.freeze({ ...snapshot, mode: command.mode });
                }
                else if (!snapshot.enabled)
                    return "ignored";
                const bounds = geometry(context);
                const current = snapshot.zoom;
                if (!bounds || current === null)
                    return "accepted";
                const requested = command.type === "zoom-in"
                    ? (Math.floor(current * 10 + 1e-9) + 1) / 10
                    : command.type === "zoom-out"
                        ? (Math.ceil(current * 10 - 1e-9) - 1) / 10
                        : command.type === "actual-size"
                            ? 1
                            : command.type === "double-zoom" &&
                                Math.abs(current / bounds.base - 1) <= 0.001
                                ? Math.max(bounds.base * 2, 1)
                                : bounds.base;
                const zoom = clamp(requested, bounds.lower, bounds.upper);
                if ((command.type === "zoom-in" ||
                    command.type === "zoom-out" ||
                    (command.type === "double-zoom" &&
                        Math.abs(current / bounds.base - 1) <= 0.001)) &&
                    zoom === current)
                    return "ignored";
                snapshot = Object.freeze({
                    ...snapshot,
                    zoom,
                    defaultZoom: bounds.base,
                    minZoom: bounds.lower,
                    maxZoom: bounds.upper,
                    relativeZoom: zoom / bounds.base,
                    lockedZoom: snapshot.locked ? zoom : null,
                    feedback: command.type === "set-view-mode"
                        ? Object.freeze({ type: "mode", mode: command.mode })
                        : Object.freeze({ type: "zoom", zoom }),
                    offset: (command.type === "double-zoom" &&
                        Math.abs(current / bounds.base - 1) > 0.001) ||
                        command.type === "reset-zoom" ||
                        command.type === "set-view-mode" ||
                        !previous.zoom ||
                        !context.canvas ||
                        !context.media.dimensions
                        ? Object.freeze({ x: 0, y: 0 })
                        : imageOffset({
                            canvas: context.canvas,
                            dimensions: context.media.dimensions,
                            from: { ...previous, zoom: previous.zoom },
                            to: { zoom, rotation: snapshot.rotation },
                            anchor: "anchor" in command ? command.anchor : undefined,
                        }),
                });
                return "accepted";
            },
        };
    }

    function createInformationMotion(options) {
        let target = Number(options.open);
        let dragging = false;
        let settling = false;
        let base = target;
        let stable = target;
        let pointer = null;
        const now = () => options.boundary?.now() ?? performance.now();
        let display = null;
        const motion = createProgressMotion(options.boundary, {
            render: (position) => display?.render(position),
            animate(spring, finish) {
                if (!display?.animate)
                    throw new Error("Information animations are unavailable.");
                return display.animate(spring, finish);
            },
        }, () => {
            settling = false;
            options.changed();
        });
        motion.drag(target, 0);
        let frame = null;
        let pending = null;
        let generation = 0;
        const flush = (discard = false) => {
            generation++;
            if (frame !== null)
                options.boundary?.cancelFrame(frame);
            frame = null;
            const point = pending;
            pending = null;
            if (point && !discard)
                motion.drag(point.position, point.velocity);
        };
        const drag = (position, velocity) => {
            pending = { position: Math.max(0, Math.min(1, position)), velocity };
            if (!options.boundary) {
                flush();
                return;
            }
            if (frame !== null)
                return;
            const identity = ++generation;
            frame = options.boundary.requestFrame(() => {
                if (identity !== generation)
                    return;
                frame = null;
                flush();
            });
        };
        const begin = () => {
            base = motion.take().position;
            stable = target;
            dragging = true;
            settling = false;
            options.changed();
        };
        const settle = (next, velocity) => {
            flush();
            target = next;
            dragging = false;
            settling = true;
            options.changed();
            motion.settle(target, velocity);
        };
        const interrupt = () => {
            flush(true);
            if (dragging)
                target = stable;
            pointer = null;
            dragging = false;
            motion.finish(target);
        };
        return {
            handling: () => pointer !== null,
            handle(input, height) {
                if (input.type === "pointercancel" ||
                    input.type === "lostpointercapture") {
                    if (!pointer || pointer.id !== input.pointerId)
                        return "ignored";
                    interrupt();
                    return "accepted";
                }
                if (input.type !== "pointerdown" &&
                    input.type !== "pointermove" &&
                    input.type !== "pointerup")
                    return "ignored";
                if (![input.x, input.y].every(Number.isFinite))
                    return "invalid";
                if (input.type === "pointerdown") {
                    if (pointer ||
                        input.pointerType !== "touch" ||
                        (!target && !settling) ||
                        (input.button && input.button !== 0))
                        return "ignored";
                    begin();
                    pointer = {
                        id: input.pointerId,
                        start: input.y,
                        latest: input.y,
                        samples: [{ y: input.y, time: now() }],
                    };
                    return "accepted";
                }
                if (!pointer || pointer.id !== input.pointerId)
                    return "ignored";
                pointer.latest = input.y;
                const point = { y: input.y, time: now() };
                if (pointer.samples.at(-1)?.time === point.time)
                    pointer.samples[pointer.samples.length - 1] = point;
                else
                    pointer.samples.push(point);
                while (pointer.samples.length > 2 &&
                    ((pointer.samples[0]?.time ?? 0) < point.time - 90 ||
                        pointer.samples.length > 16))
                    pointer.samples.shift();
                const first = pointer.samples[0];
                const elapsed = first ? point.time - first.time : 0;
                const velocity = first && elapsed >= 8 && elapsed <= 90
                    ? (point.y - first.y) / (elapsed / 1000) / height
                    : 0;
                const delta = (input.y - pointer.start) / height;
                drag(base - delta, -velocity);
                if (input.type === "pointerup") {
                    pointer = null;
                    settle(delta === 0 && velocity === 0
                        ? stable
                        : Number(chooseSwipe(delta, velocity) <= 0), -velocity);
                }
                return "accepted";
            },
            snapshot: () => ({
                open: !!target,
                dragging,
                settling,
                visible: !!target || dragging || settling,
            }),
            begin,
            move(delta, velocity) {
                drag(base + delta, velocity);
            },
            release(velocity) {
                flush();
                settle(Number(motion.get().position + velocity * 0.16 >= 0.5), velocity);
            },
            set(open) {
                const point = motion.take();
                settle(Number(open), point.velocity);
            },
            interrupt,
            attach(next) {
                display = next;
                next.render(motion.get().position);
                return () => {
                    if (display === next)
                        display = null;
                };
            },
            dispose() {
                flush(true);
                motion.dispose();
                pointer = null;
                display = null;
            },
        };
    }

    /** Coordinates count pages, independently of the collection's looping positions. */
    function createMainSwipe(options) {
        let logical = 0;
        let dragging = false;
        let running = false;
        let start = 0;
        let inherited = 0;
        let moved = false;
        let displacement = 0;
        let committed = false;
        let pending = null;
        let frame = null;
        const flush = () => {
            if (frame !== null)
                options.boundary?.cancelFrame(frame);
            frame = null;
            if (pending)
                motion.drag(pending.position, pending.velocity);
            pending = null;
        };
        let windowPage = 0;
        const motion = createProgressMotion(options.boundary, options.display, () => {
            running = false;
            dragging = false;
            committed = false;
            options.end();
            options.changed();
        }, (position) => {
            const page = Math.floor(position);
            options.observed?.(position, page !== windowPage);
            if (page === windowPage)
                return;
            windowPage = page;
            options.display.render(position);
            options.changed();
        });
        return {
            coordinates() {
                if (!running && !dragging)
                    return [logical];
                const page = Math.floor(motion.get().position);
                return [...new Set([page - 1, page, page + 1, page + 2, logical])].sort((a, b) => a - b);
            },
            getSnapshot: () => Object.freeze({
                active: running || dragging,
                settling: running && !dragging,
                committed,
                coordinate: logical,
            }),
            busy: () => running || dragging,
            begin() {
                const point = motion.take();
                start = point.position;
                inherited = point.velocity;
                moved = false;
                displacement = 0;
                dragging = true;
                if (!running)
                    options.begin();
                running = true;
                options.changed();
            },
            move(delta, velocity) {
                moved = true;
                displacement = -delta;
                pending = {
                    position: start + Math.max(-1, Math.min(1, -delta)),
                    velocity: -velocity,
                };
                if (!options.boundary)
                    flush();
                else if (frame === null)
                    frame = options.boundary.requestFrame(flush);
            },
            release(velocity) {
                flush();
                const speed = moved ? -velocity : inherited;
                const direction = chooseSwipe(displacement, speed);
                dragging = false;
                if (direction) {
                    committed = true;
                    logical += direction;
                    options.commit(direction);
                }
                options.changed();
                motion.settle(logical, speed);
            },
            interrupt() {
                if (!running && !dragging)
                    return;
                flush();
                dragging = false;
                motion.finish(logical);
            },
            dispose() {
                if (frame !== null)
                    options.boundary?.cancelFrame(frame);
                frame = null;
                pending = null;
                running = false;
                dragging = false;
                motion.dispose();
            },
        };
    }

    // Read common image headers before asking the browser to allocate decoded pixels.
    // Unrecognized or incomplete headers still receive the post-decode budget check.
    function readImageDimensions(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const text = (at, count) => String.fromCharCode(...bytes.subarray(at, at + count));
        if (bytes.length >= 24 &&
            text(0, 8) === "\x89PNG\r\n\x1a\n" &&
            text(12, 4) === "IHDR")
            return { width: view.getUint32(16), height: view.getUint32(20) };
        if (bytes.length >= 10 && ["GIF87a", "GIF89a"].includes(text(0, 6)))
            return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
        if (bytes.length >= 30 && text(0, 4) === "RIFF" && text(8, 4) === "WEBP") {
            if (text(12, 4) === "VP8X")
                return {
                    width: 1 +
                        view.getUint8(24) +
                        (view.getUint8(25) << 8) +
                        (view.getUint8(26) << 16),
                    height: 1 +
                        view.getUint8(27) +
                        (view.getUint8(28) << 8) +
                        (view.getUint8(29) << 16),
                };
            if (text(12, 4) === "VP8 " && text(23, 3) === "\x9d\x01\x2a")
                return {
                    width: view.getUint16(26, true) & 0x3fff,
                    height: view.getUint16(28, true) & 0x3fff,
                };
            if (text(12, 4) === "VP8L" && bytes[20] === 0x2f) {
                const packed = view.getUint32(21, true);
                return {
                    width: (packed & 0x3fff) + 1,
                    height: ((packed >>> 14) & 0x3fff) + 1,
                };
            }
        }
        if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
            let at = 2;
            while (at + 3 < bytes.length) {
                if (bytes[at] !== 0xff)
                    return null;
                while (bytes[at] === 0xff)
                    at++;
                const marker = bytes[at++];
                if (marker === undefined || marker === 0xda || marker === 0xd9)
                    break;
                if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
                    continue;
                if (at + 2 > bytes.length)
                    break;
                const length = view.getUint16(at);
                if (length < 2 || at + length > bytes.length)
                    break;
                if (length >= 7 &&
                    [
                        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd,
                        0xce, 0xcf,
                    ].includes(marker))
                    return {
                        width: view.getUint16(at + 5),
                        height: view.getUint16(at + 3),
                    };
                at += length;
            }
        }
        return null;
    }

    /** Owned by the session media resources, independently of static image budgets. */
    function createNativeVideo(boundary, changed) {
        let playback = null;
        let target = null;
        let snapshot = Object.freeze({
            active: false,
            retrying: false,
            status: "idle",
        });
        let generation = 0;
        let timer;
        const stop = () => {
            generation++;
            if (timer !== undefined)
                clearTimeout(timer);
            timer = undefined;
            const previous = playback;
            playback = null;
            previous?.release();
            snapshot = Object.freeze({
                active: false,
                status: "idle",
                retrying: false,
            });
        };
        return {
            getSnapshot: () => snapshot,
            attach(node) {
                target = node;
                playback?.mount(node);
                return () => {
                    if (target === node)
                        target = null;
                };
            },
            start(url) {
                if (!boundary || playback)
                    return "ignored";
                if (snapshot.status === "unsupported")
                    return "ignored";
                const identity = ++generation;
                const retrying = snapshot.status === "failed";
                const progress = { progress: 0, timeupdate: 0 };
                const fail = (unsupported = false) => {
                    if (identity !== generation)
                        return;
                    stop();
                    snapshot = Object.freeze({
                        active: false,
                        retrying: false,
                        status: unsupported ? "unsupported" : "failed",
                    });
                    changed();
                };
                const watch = () => {
                    if (timer !== undefined)
                        clearTimeout(timer);
                    timer = setTimeout(() => {
                        timer = undefined;
                        fail();
                    }, 30_000);
                };
                try {
                    playback = boundary.create(url, (event) => {
                        if (identity !== generation)
                            return;
                        if (event.type === "error")
                            return fail(event.unsupported);
                        if (event.type === "ended")
                            stop();
                        else if (event.type === "progress" || event.type === "timeupdate") {
                            if (Number.isFinite(event.value) &&
                                (event.type === "timeupdate"
                                    ? event.value !== progress.timeupdate
                                    : event.value > progress.progress)) {
                                progress[event.type] = event.value;
                                if (snapshot.status !== "paused")
                                    watch();
                            }
                            return;
                        }
                        else if (event.type === "pause") {
                            if (timer !== undefined)
                                clearTimeout(timer);
                            timer = undefined;
                            snapshot = Object.freeze({
                                active: true,
                                status: "paused",
                                retrying: false,
                            });
                        }
                        else {
                            if (event.type === "waiting" && snapshot.status === "paused")
                                return;
                            if (timer === undefined)
                                watch();
                            snapshot = Object.freeze({
                                active: true,
                                retrying: event.type === "playing" ? false : retrying,
                                status: event.type === "playing" ? "playing" : "loading",
                            });
                        }
                        changed();
                    });
                }
                catch (error) {
                    fail(error instanceof Error && error.name === "NotSupportedError");
                    return "accepted";
                }
                snapshot = Object.freeze({ active: true, status: "loading", retrying });
                if (target)
                    playback.mount(target);
                watch();
                changed();
                if (identity === generation)
                    void playback
                        .play()
                        .catch((error) => fail(error instanceof Error && error.name === "NotSupportedError"));
                return "accepted";
            },
            stop,
        };
    }

    function sameDemand(previous, next) {
        return (previous?.collectionVersion === next.collectionVersion &&
            previous?.current === next.current &&
            ["thumbnails", "originals"].every((type) => previous[type].length === next[type].length &&
                previous[type].every((entry, index) => entry.image === next[type][index]?.image &&
                    entry.distance === next[type][index]?.distance)) &&
            previous.cachedImages.length === next.cachedImages.length &&
            previous.cachedImages.every((image, index) => image === next.cachedImages[index]));
    }
    const thumbnailDownloadBudget = 32 * 1024 * 1024;
    const thumbnailDecodedBudget = 64 * 1024 * 1024;
    const originalDecodedBudget = 512 * 1024 * 1024;
    const idle = () => Object.freeze({
        status: "unavailable",
        download: "idle",
        decode: "idle",
        retrying: false,
        failure: null,
    });
    const resource = (key, type) => ({
        key,
        type,
        imageIds: new Set(),
        demanded: false,
        priority: 0,
        distance: 0,
        lastUsed: 0,
        estimate: 0,
        phase: null,
        url: null,
        state: idle(),
        content: null,
        bytes: 0,
        decodedBytes: 0,
        blob: null,
        abort: null,
    });
    class BudgetExceeded extends Error {
    }
    // Pixel accounting also requires a safe integer byte count.
    function pixelDimensions(size) {
        const dimensions = positiveDimensions(size);
        if (!dimensions)
            return null;
        const { width, height } = dimensions;
        return Number.isSafeInteger(width) &&
            Number.isSafeInteger(height) &&
            Number.isSafeInteger(width * height * 4)
            ? Object.freeze({ width, height })
            : null;
    }
    function createMediaResources(boundary, videoBoundary, frames) {
        const listeners = new Set();
        const resources = new Map();
        const thumbnails = new Map();
        const originals = new Map();
        const files = new Map();
        let visibleIds = new Set();
        let image = null;
        let stopped = false;
        let disposed = false;
        let originalsPaused = false;
        let filmstripActive = false;
        let progressTimer;
        let progressDirty = false;
        let notificationFrame;
        let thumbnailItems = Object.freeze([]);
        const video = createNativeVideo(videoBoundary, publish);
        let snapshot = state();
        let snapshotDirty = false;
        let lastDemand;
        function readSnapshot() {
            if (snapshotDirty) {
                snapshotDirty = false;
                snapshot = state();
            }
            return snapshot;
        }
        let pumping = false;
        let activeOriginalDecodes = 0;
        let useOrder = 0;
        function state() {
            const thumbnail = image ? thumbnails.get(image.id) : undefined;
            const original = image ? originals.get(image.id) : undefined;
            const primary = primaryFile(image);
            const size = pixelDimensions(primary.file) ?? pixelDimensions(original?.content);
            const originalContent = originalsPaused ? null : original?.content;
            const content = originalContent ?? thumbnail?.content ?? null;
            const nextThumbnails = [...thumbnails]
                .filter(([, r]) => r.demanded)
                .map(([imageId, r]) => Object.freeze({
                imageId,
                url: r.content?.url ?? null,
                status: r.state.status,
            }));
            if (nextThumbnails.length !== thumbnailItems.length ||
                nextThumbnails.some((item, index) => {
                    const previous = thumbnailItems[index];
                    return (item.imageId !== previous?.imageId ||
                        item.url !== previous?.url ||
                        item.status !== previous?.status);
                }))
                thumbnailItems = Object.freeze(nextThumbnails);
            return Object.freeze({
                video: video.getSnapshot(),
                status: content
                    ? "ready"
                    : [thumbnail, original].some((r) => r?.state.status === "loading")
                        ? "loading"
                        : [thumbnail, original].some((r) => r?.state.status === "failed")
                            ? "failed"
                            : "unavailable",
                url: content?.url ?? null,
                fallbackUrl: originalContent?.decoding === "deferred"
                    ? (thumbnail?.content?.url ?? null)
                    : undefined,
                display: originalContent
                    ? "original"
                    : thumbnail?.content
                        ? "thumbnail"
                        : "placeholder",
                kind: primary.kind,
                dimensions: size,
                imageOperationsEnabled: content !== null && size !== null && primary.supportsImageOperations,
                thumbnail: thumbnail?.state ?? idle(),
                original: original?.state ?? idle(),
                originalsPaused,
                mainImages: Object.freeze([...new Set([...originals.keys(), ...thumbnails.keys()])].flatMap((imageId) => {
                    const original = originals.get(imageId);
                    const thumbnail = thumbnails.get(imageId);
                    const content = (!originalsPaused && original?.demanded
                        ? original.content
                        : null) ?? (thumbnail?.demanded ? thumbnail.content : null);
                    return content
                        ? [
                            {
                                imageId,
                                url: content.url,
                                fallbackUrl: content.decoding === "deferred"
                                    ? (thumbnail?.content?.url ?? null)
                                    : undefined,
                                width: content.width,
                                height: content.height,
                            },
                        ]
                        : [];
                })),
                thumbnails: thumbnailItems,
                resources: Object.freeze({
                    activeVideoPlayers: video.getSnapshot().active ? 1 : 0,
                    thumbnailBytes: total("thumbnail", "bytes"),
                    thumbnailDecodedBytes: total("thumbnail", "decodedBytes"),
                    originalBytes: total("original", "bytes"),
                    originalDecodedBytes: total("original", "decodedBytes"),
                    currentOriginalOversized: (original?.decodedBytes ?? 0) > originalDecodedBudget,
                    pendingRequests: [...resources.values()].filter((r) => r.phase === "download").length,
                    pendingDecodes: [...resources.values()].filter((r) => r.phase === "decode").length,
                    pendingThumbnailRequests: count("thumbnail", "download"),
                    queuedThumbnailRequests: count("thumbnail", "queued"),
                    pendingOriginalRequests: count("original", "download"),
                    queuedOriginalRequests: count("original", "queued"),
                    pendingOriginalDecodes: count("original", "decode"),
                    cachedThumbnails: [...resources.values()].filter((r) => r.type === "thumbnail" && r.content).length,
                    retainedOriginals: [...resources.values()].filter((r) => r.type === "original" && r.content).length,
                }),
            });
        }
        function total(type, property) {
            return [...resources.values()]
                .filter((r) => r.type === type)
                .reduce((sum, r) => sum + r[property], 0);
        }
        function count(type, phase) {
            return [...resources.values()].filter((r) => r.type === type && r.phase === phase).length;
        }
        function prioritize(r) {
            const visible = r.type === "thumbnail" &&
                [...r.imageIds].some((id) => visibleIds.has(id));
            r.priority = r.imageIds.has(image?.id ?? "")
                ? 0
                : visible
                    ? 1
                    : 2 + r.distance;
        }
        function cancelNotification() {
            if (notificationFrame !== undefined)
                frames?.cancelFrame(notificationFrame);
            notificationFrame = undefined;
        }
        function notify() {
            readSnapshot();
            cancelNotification();
            for (const listener of listeners)
                listener();
        }
        function publish(changed) {
            progressDirty = false;
            snapshotDirty = true;
            // Accounting and cancellation remain synchronous. Only background presentation
            // waits for a frame; current loading must be observable before request/decode.
            if (frames && changed && !changed.imageIds.has(image?.id ?? "")) {
                notificationFrame ??= frames.requestFrame(() => {
                    notificationFrame = undefined;
                    if (!disposed && !stopped)
                        notify();
                });
            }
            else
                notify();
        }
        function cancelProgress() {
            cancelNotification();
            if (progressTimer !== undefined)
                clearTimeout(progressTimer);
            progressTimer = undefined;
            progressDirty = false;
        }
        function publishProgress() {
            if (disposed || stopped)
                return;
            progressDirty = true;
            if (progressTimer !== undefined)
                return;
            progressTimer = setTimeout(() => {
                progressTimer = undefined;
                if (progressDirty && !disposed && !stopped)
                    publish();
            }, 100);
        }
        function release(current) {
            if (current.timer !== undefined)
                clearTimeout(current.timer);
            current.timer = undefined;
            current.abort?.abort();
            current.abort = null;
            current.resumeDecode?.(false);
            current.resumeDecode = undefined;
            current.content?.release();
            current.content = null;
            current.bytes = 0;
            current.decodedBytes = 0;
            current.blob = null;
            current.cachedUrl = undefined;
            current.state = idle();
            current.phase = null;
        }
        function makeRoom(current, property, amount) {
            const budget = property === "bytes"
                ? thumbnailDownloadBudget
                : current.type === "thumbnail"
                    ? thumbnailDecodedBudget
                    : originalDecodedBudget;
            const isCurrent = current.imageIds.has(image?.id ?? "");
            if (current.type === "original" && isCurrent && amount > budget) {
                for (const other of resources.values())
                    if (other !== current && other.type === "original")
                        release(other);
            }
            const limit = current.type === "original" && isCurrent
                ? Math.max(budget, amount)
                : budget;
            if (amount > limit)
                return false;
            while (total(current.type, property) - current[property] + amount > limit) {
                const victim = [...resources.values()]
                    .filter((r) => r !== current &&
                    r.type === current.type &&
                    r[property] > 0 &&
                    !r.imageIds.has(image?.id ?? "") &&
                    (!r.demanded || r.priority >= current.priority))
                    .sort((a, b) => Number(a.demanded) - Number(b.demanded) ||
                    b.priority - a.priority ||
                    a.lastUsed - b.lastUsed)[0];
                if (!victim)
                    return false;
                release(victim);
            }
            return true;
        }
        function pump() {
            if (pumping || disposed || stopped || !boundary)
                return;
            pumping = true;
            for (const type of ["thumbnail", "original"]) {
                if (type === "original" && originalsPaused)
                    continue;
                const limit = type === "thumbnail" ? 4 : 2;
                while (count(type, "download") < limit) {
                    const next = [...resources.values()]
                        .filter((r) => r.type === type &&
                        r.demanded &&
                        r.phase === "queued" &&
                        (type !== "thumbnail" || !filmstripActive || r.priority < 2))
                        .sort((a, b) => a.priority - b.priority)[0];
                    if (!next || disposed || stopped)
                        break;
                    const currentOriginal = image ? originals.get(image.id) : undefined;
                    if (type === "original" &&
                        next !== currentOriginal &&
                        (currentOriginal?.estimate ?? 0) > originalDecodedBudget) {
                        next.phase = null;
                        continue;
                    }
                    if (type === "original" && next.estimate) {
                        if (!makeRoom(next, "decodedBytes", next.estimate)) {
                            next.phase = null;
                            continue;
                        }
                        next.decodedBytes = next.estimate;
                    }
                    next.phase = "download";
                    void load(next, next.state.retrying);
                }
                while (type === "thumbnail" || activeOriginalDecodes < 1) {
                    const next = [...resources.values()]
                        .filter((r) => r.type === type &&
                        r.demanded &&
                        r.phase === "waiting-decode" &&
                        (type !== "thumbnail" || !filmstripActive || r.priority < 2))
                        .sort((a, b) => a.priority - b.priority)[0];
                    if (!next || disposed || stopped)
                        break;
                    next.phase = "decode";
                    if (type === "original")
                        activeOriginalDecodes++;
                    next.resumeDecode?.(true);
                }
            }
            pumping = false;
        }
        async function load(current, retrying = false) {
            if (disposed || stopped || !boundary || !current.url)
                return;
            const abort = new AbortController();
            let ownsDecodePermit = false;
            current.abort = abort;
            const valid = () => !disposed && !stopped && current.abort === abort && !abort.signal.aborted;
            const fail = (failure = current.state.decode === "loading"
                ? "decode"
                : "download") => {
                current.state = Object.freeze({
                    ...current.state,
                    status: "failed",
                    retrying: false,
                    failure,
                    [current.state.decode === "loading" ? "decode" : "download"]: "failed",
                });
                if (!current.blob)
                    current.bytes = 0;
                if (!current.content)
                    current.decodedBytes = 0;
                current.phase = null;
                publish(current);
            };
            let lastProgress = Date.now();
            const checkTimeout = () => {
                current.timer = undefined;
                if (!valid())
                    return;
                const remaining = 30_000 - (Date.now() - lastProgress);
                if (remaining > 0) {
                    current.timer = setTimeout(checkTimeout, remaining);
                }
                else {
                    fail("timeout");
                    abort.abort();
                    pump();
                    publish(current);
                }
            };
            const watch = () => {
                lastProgress = Date.now();
                current.timer ??= setTimeout(checkTimeout, 30_000);
            };
            current.state = Object.freeze({
                status: "loading",
                download: current.blob ? "ready" : "loading",
                decode: current.blob ? "loading" : "idle",
                retrying,
                failure: null,
            });
            publish(current);
            if (!valid())
                return;
            watch();
            try {
                if (!current.blob) {
                    const response = await boundary.request(current.url, abort.signal);
                    if (!valid()) {
                        await response.body?.cancel().catch(() => { });
                        return;
                    }
                    if (!response.ok || !response.body)
                        throw new Error("The media response is unavailable.");
                    const reader = response.body.getReader();
                    const cancelReader = () => {
                        void reader.cancel().catch(() => { });
                    };
                    abort.signal.addEventListener("abort", cancelReader, { once: true });
                    const chunks = [];
                    let header = new Uint8Array(0);
                    let size = 0;
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (!valid())
                                return;
                            if (done)
                                break;
                            size += value.byteLength;
                            if (current.type === "thumbnail" &&
                                !makeRoom(current, "bytes", size)) {
                                await reader.cancel();
                                throw new BudgetExceeded("The thumbnail exceeds its download budget.");
                            }
                            chunks.push(value);
                            if (header.length < 256 * 1024) {
                                const next = new Uint8Array(Math.min(256 * 1024, header.length + value.length));
                                next.set(header);
                                next.set(value.subarray(0, next.length - header.length), header.length);
                                header = next;
                            }
                            current.bytes = size;
                            publishProgress();
                            if (value.byteLength)
                                watch();
                        }
                    }
                    finally {
                        abort.signal.removeEventListener("abort", cancelReader);
                        reader.releaseLock();
                    }
                    if (!valid())
                        return;
                    const hint = readImageDimensions(header);
                    if (hint) {
                        current.state = Object.freeze({
                            ...current.state,
                            download: "ready",
                            decode: "loading",
                        });
                        const estimate = hint.width * hint.height * 4;
                        if (!makeRoom(current, "decodedBytes", estimate))
                            throw new BudgetExceeded("The image exceeds its decoded pixel budget.");
                        current.decodedBytes = estimate;
                        current.estimate = estimate;
                    }
                    current.blob = new Blob(chunks, {
                        type: response.headers.get("content-type") ?? "application/octet-stream",
                    });
                    // Reuse immutable HTTP bytes in the browser image cache instead of
                    // encoding a second, unrelated data URL. Other responses keep the blob.
                    const cacheControl = response.headers.get("cache-control") ?? "";
                    const directives = cacheControl.toLowerCase().split(/\s*,\s*/);
                    const maxAge = directives.find((value) => value.startsWith("max-age="));
                    current.cachedUrl =
                        directives.includes("immutable") &&
                            !directives.includes("no-store") &&
                            !directives.some((value) => /^no-cache(?:=|$)/.test(value)) &&
                            Number(maxAge?.slice("max-age=".length)) >
                                Math.max(0, Number(response.headers.get("age") ?? 0))
                            ? response.url || undefined
                            : undefined;
                    chunks.length = 0;
                    current.state = Object.freeze({
                        ...current.state,
                        download: "ready",
                        decode: "loading",
                    });
                }
                if (!valid())
                    return;
                if (current.estimate) {
                    if (!makeRoom(current, "decodedBytes", current.estimate))
                        throw new BudgetExceeded("The image exceeds its decoded pixel budget.");
                    current.decodedBytes = current.estimate;
                }
                if (current.timer !== undefined)
                    clearTimeout(current.timer);
                current.timer = undefined;
                current.phase = "waiting-decode";
                let wake;
                const granted = await new Promise((resolve) => {
                    wake = resolve;
                    current.resumeDecode = resolve;
                    pump();
                    publish(current);
                });
                ownsDecodePermit = granted && current.type === "original";
                if (current.resumeDecode === wake)
                    current.resumeDecode = undefined;
                if (!valid())
                    return;
                watch();
                const content = current.type === "original" && boundary.prepareOriginal
                    ? await boundary.prepareOriginal(current.blob, abort.signal, current.cachedUrl)
                    : await boundary.decode(current.blob, abort.signal, current.cachedUrl);
                const estimate = content.width * content.height * 4;
                const validDimensions = pixelDimensions(content);
                const fits = valid() &&
                    validDimensions &&
                    makeRoom(current, "decodedBytes", estimate);
                if (!fits) {
                    content.release();
                    if (valid()) {
                        current.blob = null;
                        fail(validDimensions ? "budget" : "decode");
                    }
                    return;
                }
                current.content = content;
                current.blob = null;
                current.decodedBytes = estimate;
                current.estimate = estimate;
                current.lastUsed = ++useOrder;
                current.state = Object.freeze({
                    status: "ready",
                    download: "ready",
                    decode: content.decoding ?? "ready",
                    retrying: false,
                    failure: null,
                });
                current.phase = null;
            }
            catch (error) {
                if (valid())
                    fail(error instanceof BudgetExceeded ? "budget" : undefined);
            }
            finally {
                if (ownsDecodePermit)
                    activeOriginalDecodes--;
                if (current.abort === abort) {
                    if (current.timer !== undefined)
                        clearTimeout(current.timer);
                    current.timer = undefined;
                }
                pump();
                if (!disposed && !stopped)
                    publish(current);
            }
        }
        return {
            attachVideoDisplay: video.attach,
            stopVideo() {
                if (!video.getSnapshot().active)
                    return "ignored";
                video.stop();
                publish();
                return "accepted";
            },
            playVideo() {
                if (stopped ||
                    disposed ||
                    readSnapshot().kind !== "video" ||
                    !image?.paths.image)
                    return "ignored";
                return video.start(image.paths.image);
            },
            getSnapshot: readSnapshot,
            setVisibleMedia(imageIds) {
                if (disposed || stopped)
                    return "ignored";
                const next = new Set(imageIds.filter((id) => thumbnails.has(id)));
                if (next.size === visibleIds.size &&
                    [...next].every((id) => visibleIds.has(id)))
                    return "ignored";
                visibleIds = next;
                for (const r of resources.values()) {
                    prioritize(r);
                    if ([...r.imageIds].some((id) => visibleIds.has(id)))
                        r.lastUsed = ++useOrder;
                }
                pump();
                publish();
                return "accepted";
            },
            setFilmstripActive(active) {
                if (disposed || stopped || filmstripActive === active)
                    return;
                filmstripActive = active;
                // Keep in-flight work. Only defer starting offscreen work until input settles.
                if (!active)
                    pump();
            },
            setOriginalsPaused(paused) {
                if (disposed || stopped || originalsPaused === paused)
                    return "ignored";
                originalsPaused = paused;
                for (const r of resources.values()) {
                    if (r.type !== "original" || !r.demanded)
                        continue;
                    if (paused && r.phase)
                        release(r);
                    else if (!paused && !r.content && r.state.status === "unavailable")
                        r.phase = "queued";
                }
                pump();
                publish();
                return "accepted";
            },
            subscribe(listener) {
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
            setDemand(demand) {
                if (disposed || stopped || sameDemand(lastDemand, demand))
                    return;
                if (lastDemand &&
                    lastDemand.collectionVersion !== demand.collectionVersion) {
                    for (const r of resources.values())
                        if (r.content)
                            r.retainedAcrossRefresh = true;
                }
                // Store before notifying: observers can synchronously reenter the manager.
                lastDemand = demand;
                const changed = image?.id !== demand.current?.id;
                if (changed ||
                    image?.paths.image !== demand.current?.paths.image ||
                    primaryFile(image).file?.id !== primaryFile(demand.current).file?.id)
                    video.stop();
                image = demand.current;
                const previousDemand = new Set([...resources.values()].filter((r) => r.demanded).map((r) => r.key));
                const cached = new Map(demand.cachedImages.map((image) => [image.id, image]));
                const cachedIds = new Set(cached.keys());
                for (const candidate of [...demand.thumbnails, ...demand.originals]) {
                    const nextFile = primaryFile(candidate.image).file?.id;
                    const previous = files.get(candidate.image.id);
                    if (previous && previous !== nextFile) {
                        for (const [key, r] of resources)
                            if (r.imageIds.has(candidate.image.id)) {
                                release(r);
                                resources.delete(key);
                            }
                    }
                    if (nextFile)
                        files.set(candidate.image.id, nextFile);
                }
                for (const id of files.keys())
                    if (!cachedIds.has(id))
                        files.delete(id);
                thumbnails.clear();
                originals.clear();
                for (const r of resources.values()) {
                    r.demanded = false;
                    for (const id of r.imageIds) {
                        const owner = cached.get(id);
                        if ((!owner && !r.retainedAcrossRefresh) ||
                            (owner &&
                                (r.type === "thumbnail"
                                    ? owner.paths.thumbnail
                                    : owner.paths.image) !== r.url))
                            r.imageIds.delete(id);
                    }
                }
                for (const type of ["thumbnail", "original"]) {
                    const targets = type === "thumbnail" ? thumbnails : originals;
                    for (const { image: candidate, distance } of demand[type === "thumbnail" ? "thumbnails" : "originals"]) {
                        const primary = primaryFile(candidate);
                        const url = type === "thumbnail" ? primary.thumbnailUrl : primary.originalUrl;
                        if (!url)
                            continue;
                        const fileId = primary.file?.id;
                        const key = JSON.stringify([type, url]);
                        let r = resources.get(key);
                        if (r && fileId && r.fileId && r.fileId !== fileId) {
                            release(r);
                            resources.delete(key);
                            r = undefined;
                        }
                        if (!r) {
                            r = resource(key, type);
                            r.url = url;
                            r.phase = "queued";
                            resources.set(key, r);
                        }
                        else if ((changed || !previousDemand.has(key)) &&
                            !r.content &&
                            !r.phase &&
                            r.state.status === "unavailable")
                            r.phase = "queued";
                        if (!r.demanded)
                            r.distance = distance;
                        if (fileId)
                            r.fileId = fileId;
                        r.demanded = true;
                        r.imageIds.add(candidate.id);
                        prioritize(r);
                        targets.set(candidate.id, r);
                        const size = type === "original" ? pixelDimensions(primary.file) : null;
                        if (size)
                            r.estimate = Math.max(r.estimate, size.width * size.height * 4);
                        if (candidate.id === image?.id)
                            r.lastUsed = ++useOrder;
                    }
                }
                for (const [key, r] of resources) {
                    const oversizedNeighbor = r.type === "original" &&
                        r.decodedBytes > originalDecodedBudget &&
                        !r.imageIds.has(image?.id ?? "");
                    if (oversizedNeighbor)
                        release(r);
                    if ((!r.demanded &&
                        ((!r.retainedAcrossRefresh && r.type === "original") ||
                            !r.content)) ||
                        r.imageIds.size === 0) {
                        release(r);
                        resources.delete(key);
                    }
                }
                const originalResources = [...resources.values()].filter((r) => r.type === "original");
                const victims = originalResources
                    .filter((r) => !r.demanded)
                    .sort((a, b) => a.lastUsed - b.lastUsed);
                let excess = originalResources.length - 3;
                for (const victim of victims) {
                    if (excess-- <= 0)
                        break;
                    release(victim);
                    resources.delete(victim.key);
                }
                pump();
                publish();
            },
            stop(retained) {
                stopped = true;
                cancelProgress();
                video.stop();
                for (const current of resources.values()) {
                    if (retained) {
                        const ids = current.type === "original"
                            ? retained.mainImageIds
                            : [...retained.mainImageIds, ...retained.thumbnailIds];
                        if (!ids.some((id) => current.imageIds.has(id))) {
                            release(current);
                            current.demanded = false;
                            continue;
                        }
                    }
                    if (current.timer !== undefined)
                        clearTimeout(current.timer);
                    current.timer = undefined;
                    current.abort?.abort();
                    current.resumeDecode?.(false);
                    current.resumeDecode = undefined;
                    if (!current.content) {
                        current.state = idle();
                        current.bytes = 0;
                        current.decodedBytes = 0;
                        current.blob = null;
                    }
                    current.phase = null;
                }
                snapshotDirty = false;
                snapshot = state();
            },
            retry(target) {
                if (disposed || stopped || !boundary)
                    return "ignored";
                const thumbnail = image ? thumbnails.get(image.id) : undefined;
                const original = image ? originals.get(image.id) : undefined;
                const failed = (target === "failed"
                    ? [thumbnail, original]
                    : [target === "thumbnail" ? thumbnail : original]).filter((current) => current?.state.status === "failed");
                if (!failed.length)
                    return "ignored";
                for (const current of failed) {
                    current.phase = "queued";
                    current.state = Object.freeze({
                        ...current.state,
                        status: "loading",
                        retrying: true,
                        failure: null,
                    });
                }
                pump();
                publish();
                return "accepted";
            },
            dispose() {
                if (disposed)
                    return;
                disposed = true;
                cancelProgress();
                video.stop();
                for (const r of resources.values())
                    release(r);
                resources.clear();
                thumbnails.clear();
                originals.clear();
                files.clear();
                image = null;
                lastDemand = undefined;
                snapshotDirty = false;
                snapshot = state();
                listeners.clear();
            },
        };
    }

    function createMetadataWrites(boundary) {
        const listeners = new Set();
        const images = new Map();
        let version = 0;
        const reads = new Set();
        const holders = new Set();
        function collect() {
            for (const [id, state] of images) {
                if (state.queue.length ||
                    state.blocked ||
                    [...holders].some((holder) => holder.ids.has(id)) ||
                    [...reads].some((read) => read.version < Math.max(...Object.values(state.versions))))
                    continue;
                images.delete(id);
            }
        }
        const publish = (id, fields, committedField) => {
            for (const listener of listeners)
                listener(id, fields, committedField);
        };
        async function request(operation) {
            const abort = new AbortController();
            let timer;
            try {
                return await Promise.race([
                    operation(abort.signal),
                    new Promise((_resolve, reject) => {
                        timer = setTimeout(() => {
                            abort.abort();
                            reject(new Error("The metadata request timed out."));
                        }, 30_000);
                    }),
                ]);
            }
            finally {
                clearTimeout(timer);
            }
        }
        function accept(id, state, operation, fields, committedField) {
            if (fields.id !== id)
                throw new Error("The metadata response has an unexpected image ID.");
            if (state.failedField === operation.field)
                state.failedField = undefined;
            state.versions[operation.field] = ++version;
            state.fields = { ...state.fields, ...fields };
            synchronize(fields, true);
            publish(id, fields, committedField);
        }
        function synchronize(fields, invalidate = false) {
            if (fields.rating100 !== undefined)
                boundary?.synchronize({ id: fields.id, rating100: fields.rating100 }, invalidate);
            if (fields.o_counter !== undefined)
                boundary?.oCount?.synchronize({ id: fields.id, o_counter: fields.o_counter }, invalidate);
        }
        async function run(id, state) {
            const operation = state.queue[0];
            if (!boundary || !operation)
                return;
            state.status = "saving";
            publish(id);
            try {
                const fields = await request(operation.execute);
                accept(id, state, operation, fields, operation.field);
            }
            catch {
                state.status = "recovering";
                publish(id);
                let recovered = false;
                try {
                    const fields = await request(operation.recover);
                    accept(id, state, operation, fields);
                    recovered = true;
                }
                catch {
                    // Failed O Count recovery pauses atomic operations until an explicit reread.
                }
                if (operation.field === "o_counter" && !recovered)
                    state.blocked = operation;
                state.status = "failed";
                state.failedField = operation.field;
                try {
                    boundary.failure(operation.image, recovered, operation.field);
                }
                catch {
                    /* Host notifications must not block queued writes. */
                }
            }
            finally {
                state.queue.shift();
                if (state.queue.length &&
                    (!state.blocked || state.queue[0]?.field === "rating100")) {
                    state.status = "saving";
                    void run(id, state);
                }
                else if (state.status !== "failed")
                    state.status = "idle";
                collect();
                publish(id);
            }
        }
        function enqueue(image, field, execute, recover, targetRating100) {
            let state = images.get(image.id);
            if (!state) {
                state = {
                    queue: [],
                    status: "idle",
                    versions: { rating100: 0, o_counter: 0 },
                    fields: { id: image.id },
                };
                images.set(image.id, state);
            }
            state.versions[field] = ++version;
            state.queue.push({
                image: { id: image.id, title: image.title },
                field,
                execute,
                recover,
                targetRating100,
            });
            if (!state.blocked && state.status !== "recovering")
                state.status = "saving";
            publish(image.id);
            if (state.queue.length === 1 &&
                state.status !== "recovering" &&
                (!state.blocked || field === "rating100"))
                void run(image.id, state);
        }
        return {
            enabled: !!boundary,
            oCountEnabled: !!boundary?.oCount,
            canSubmitOCount(id) {
                const state = images.get(id);
                return (!state?.blocked &&
                    !(state?.status === "recovering" &&
                        state.queue[0]?.field === "o_counter"));
            },
            retryOCount(id) {
                const state = images.get(id);
                const operation = state?.blocked;
                if (!state ||
                    !operation ||
                    state.status === "recovering" ||
                    (state.queue.length > 0 && state.status === "saving"))
                    return false;
                state.status = "recovering";
                publish(id);
                void (async () => {
                    try {
                        const fields = await request(operation.recover);
                        accept(id, state, operation, fields);
                        state.blocked = undefined;
                        state.status = "idle";
                        if (state.queue.length) {
                            state.status = "saving";
                            void run(id, state);
                        }
                    }
                    catch {
                        state.status = "failed";
                        try {
                            boundary?.failure(operation.image, false, "o_counter");
                        }
                        catch {
                            // Host notifications must not block recovery.
                        }
                    }
                    finally {
                        collect();
                        publish(id);
                    }
                })();
                return true;
            },
            versionCount: () => images.size,
            retain() {
                const holder = { ids: new Set() };
                holders.add(holder);
                return {
                    update(ids) {
                        holder.ids = new Set(ids);
                        collect();
                    },
                    dispose() {
                        holders.delete(holder);
                        collect();
                    },
                };
            },
            beginRead() {
                const read = {
                    version,
                    release() {
                        reads.delete(read);
                        collect();
                    },
                };
                reads.add(read);
                return read;
            },
            filterRead(image, read) {
                const state = images.get(image.id);
                if (!state)
                    return image;
                const result = { ...image };
                for (const field of ["rating100", "o_counter"]) {
                    if (state.versions[field] <= read.version &&
                        !state.queue.some((operation) => operation.field === field))
                        continue;
                    if (state.fields[field] !== undefined)
                        result[field] = state.fields[field];
                    else
                        delete result[field];
                }
                return result;
            },
            synchronizeReads(images) {
                if (!images.length)
                    return;
                if (boundary?.synchronizeMany)
                    boundary.synchronizeMany(images);
                else
                    for (const image of images)
                        synchronize(image);
            },
            getSnapshot(id, field = "rating100") {
                const state = id ? images.get(id) : undefined;
                const operations = state?.queue.filter((operation) => operation.field === field);
                const pending = operations?.length ?? 0;
                let status = "idle";
                if (field === "o_counter" && state?.blocked)
                    status = state.status === "recovering" ? "recovering" : "blocked";
                else if (pending)
                    status = state?.status ?? "idle";
                else if (state?.failedField === field)
                    status = "failed";
                return Object.freeze({
                    status,
                    pending,
                    targetRating100: operations?.at(-1)?.targetRating100,
                });
            },
            subscribe(listener) {
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
            submit(image, rating100) {
                if (!boundary)
                    return;
                const id = image.id;
                enqueue(image, "rating100", (signal) => boundary.rate(id, rating100, signal), (signal) => boundary.rating(id, signal), rating100);
            },
            submitOCount(image, operation) {
                const count = boundary?.oCount;
                if (!count)
                    return;
                const id = image.id;
                enqueue(image, "o_counter", (signal) => count.write(id, operation, signal), (signal) => count.read(id, signal));
            },
        };
    }

    function loadViewerPreferences(storage) {
        let stored = {};
        try {
            const value = JSON.parse(storage?.read() ?? "null");
            if (value && typeof value === "object")
                stored = value;
        }
        catch {
            // Unavailable or invalid browser storage leaves browsing usable.
        }
        return {
            delay: typeof stored.delay === "number" &&
                Number.isInteger(stored.delay) &&
                stored.delay >= 1 &&
                stored.delay <= 60
                ? stored.delay
                : 5,
            loop: typeof stored.loop === "boolean" ? stored.loop : false,
            random: typeof stored.random === "boolean" ? stored.random : false,
            extensionOpen: typeof stored.extensionOpen === "boolean"
                ? stored.extensionOpen
                : undefined,
        };
    }
    function saveViewerPreferences(storage, preferences) {
        try {
            storage?.write(JSON.stringify(preferences));
        }
        catch {
            // A failed preference write must not interrupt the active viewer session.
        }
    }

    function createSlideshow(advance, changed, random = Math.random, settings = { delay: 5, loop: false, random: false }) {
        let snapshot = Object.freeze({
            playing: false,
            delay: settings.delay,
            loop: settings.loop,
            random: settings.random,
            paused: false,
        });
        let position = 0;
        let total = 0;
        let ready = false;
        let blocked = false;
        let timer;
        let generation = 0;
        const remainingPositions = new Map();
        let remaining = 0;
        let lastDraw;
        let excludedFirst;
        const startRound = (excluded) => {
            remainingPositions.clear();
            remaining = total;
            excludedFirst = excluded;
        };
        const draw = () => {
            // The first draw of a new loop skips the prior round's final position.
            let index = Math.floor(random() * (remaining - (excludedFirst ? 1 : 0)));
            if (excludedFirst && index >= excludedFirst - 1)
                index++;
            excludedFirst = undefined;
            const selected = remainingPositions.get(index) ?? index + 1;
            // Remove the draw from a virtual 1..total array without loading image data.
            remaining--;
            remainingPositions.set(index, remainingPositions.get(remaining) ?? remaining + 1);
            remainingPositions.delete(remaining);
            lastDraw = selected;
            return selected;
        };
        const cancel = () => {
            generation++;
            if (timer !== undefined)
                clearTimeout(timer);
            timer = undefined;
        };
        const stop = () => {
            cancel();
            remainingPositions.clear();
            remaining = 0;
            if (snapshot.playing || snapshot.paused)
                snapshot = Object.freeze({ ...snapshot, playing: false, paused: false });
        };
        const schedule = () => {
            if (!snapshot.playing || snapshot.paused || timer !== undefined)
                return;
            const identity = generation;
            timer = setTimeout(() => {
                if (identity !== generation)
                    return;
                timer = undefined;
                if (snapshot.random) {
                    if (remaining === 0 && snapshot.loop)
                        startRound(lastDraw);
                    if (remaining === 0)
                        stop();
                    else
                        advance(draw());
                }
                else if (position >= total && !snapshot.loop)
                    stop();
                else
                    advance();
                changed();
            }, snapshot.delay * 1000);
        };
        return {
            getSnapshot: () => snapshot,
            update(nextPosition, nextTotal, displayable, busy) {
                if (nextPosition !== position ||
                    displayable !== ready ||
                    busy !== blocked)
                    cancel();
                position = nextPosition;
                if (total !== nextTotal) {
                    total = nextTotal;
                    startRound();
                }
                ready = displayable;
                blocked = busy;
                if (total < 2)
                    stop();
                const paused = snapshot.playing && (!ready || blocked);
                if (snapshot.paused !== paused)
                    snapshot = Object.freeze({ ...snapshot, paused });
                schedule();
                return snapshot;
            },
            toggle() {
                if (total < 2)
                    return "ignored";
                if (snapshot.playing)
                    stop();
                else {
                    startRound();
                    snapshot = Object.freeze({
                        ...snapshot,
                        playing: true,
                        paused: !ready || blocked,
                    });
                    schedule();
                }
                return "accepted";
            },
            setDelay(value) {
                if (!/^\d{0,2}$/.test(value))
                    return "invalid";
                const delay = value === ""
                    ? snapshot.delay
                    : Math.max(1, Math.min(60, Number(value)));
                if (delay !== snapshot.delay) {
                    cancel();
                    snapshot = Object.freeze({ ...snapshot, delay });
                    schedule();
                }
                return "accepted";
            },
            toggleLoop() {
                snapshot = Object.freeze({ ...snapshot, loop: !snapshot.loop });
            },
            toggleRandom() {
                cancel();
                startRound();
                snapshot = Object.freeze({ ...snapshot, random: !snapshot.random });
                schedule();
            },
            restart() {
                cancel();
                schedule();
            },
            resetRound() {
                cancel();
                startRound();
            },
            stop,
        };
    }

    function createViewerController(browser, lifecycle = {}) {
        const writes = createMetadataWrites(browser.metadata);
        let active = null;
        let settling = false;
        let settlingSession = null;
        let pending = null;
        const refreshers = new WeakMap();
        const subscribers = new Set();
        const publish = () => {
            for (const listener of subscribers)
                listener();
        };
        const controller = {
            getSession: () => active,
            refresh(entry, changeKey) {
                return active
                    ? (refreshers.get(active)?.(entry, changeKey) ?? "invalid")
                    : "invalid";
            },
            closeEntry(listId) {
                if (pending?.entry.listId === listId)
                    pending = null;
                if (active?.getSnapshot().entry.listId === listId)
                    active.close("unmount");
            },
            subscribe(listener) {
                subscribers.add(listener);
                return () => {
                    subscribers.delete(listener);
                };
            },
            open(entry, imageId) {
                const collection = createBrowsingSet(entry, imageId, browser.data, !!browser.thumbnail, writes);
                if (!collection)
                    return { status: "invalid" };
                const current = active?.getSnapshot();
                if (current?.status === "open" &&
                    current?.entry.listId === entry.listId &&
                    browsingIdentity(current.entry) === browsingIdentity(entry) &&
                    (entry.targetPosition !== undefined
                        ? current.position === entry.targetPosition &&
                            (!imageId || current.image?.id === imageId)
                        : current.image?.id === imageId)) {
                    collection.dispose();
                    return { status: "ignored", session: active ?? undefined };
                }
                if (active || settling) {
                    const index = entry.targetPosition === undefined
                        ? entry.images.findIndex((image) => image.id === imageId)
                        : entry.targetPosition -
                            (entry.variables.filter.page - 1) *
                                entry.variables.filter.per_page -
                            (entry.imageOffset ?? 0) -
                            1;
                    const start = Math.max(0, Math.min(index - 500, entry.images.length - 1000));
                    pending = {
                        entry: {
                            ...entry,
                            images: entry.images.slice(start, start + 1000),
                            imageOffset: (entry.imageOffset ?? 0) + start,
                        },
                        imageId,
                    };
                    collection.dispose();
                    active?.close("replaced");
                    return { status: "accepted" };
                }
                const media = createMediaResources(browser.thumbnail, browser.video, browser.motion);
                const preferences = loadViewerPreferences(browser.preferences);
                let extensionPreference = preferences.extensionOpen;
                const view = createImageView();
                const filmstrip = createFilmstrip(browser.motion, () => publishSession());
                let animateFilmstrip = true;
                let swipe;
                let swipeTarget = null;
                let swipeOrigin = 0;
                let filmstripNative = false;
                const outgoingPoses = new Map();
                let interactionBusy = () => false;
                const imageMotion = createImageMotion(browser.motion, () => publishSession());
                const slideshow = createSlideshow((position) => collection.select(position === undefined
                    ? { type: "next", source: "button" }
                    : { type: "jump", position, source: "position" }), () => publishSession(), browser.random, preferences);
                const browserActions = createBrowserActions(() => {
                    if (snapshot.status !== "open")
                        return;
                    snapshot = Object.freeze({
                        ...snapshot,
                        browserActions: browserActions.getSnapshot(),
                    });
                    publishSession();
                }, browser.download);
                let snapshot = Object.freeze({
                    status: "open",
                    slideshow: slideshow.getSnapshot(),
                    ...collection.getSnapshot(),
                    media: media.getSnapshot(),
                    filmstrip: filmstrip.getSnapshot(),
                    browserActions: browserActions.getSnapshot(),
                    mainSwipe: Object.freeze({
                        active: false,
                        settling: false,
                        committed: false,
                        coordinate: 0,
                        items: Object.freeze([]),
                    }),
                    controlsVisible: true,
                    informationOpen: false,
                    information: {
                        visible: false,
                        dragging: false,
                        settling: false,
                    },
                    ratingEditable: writes.enabled && collection.getSnapshot().totalCountKnown,
                    oCountEditable: writes.oCountEnabled && collection.getSnapshot().totalCountKnown,
                    oCountWrite: writes.getSnapshot(collection.getSnapshot().image?.id, "o_counter"),
                    ratingWrite: writes.getSnapshot(collection.getSnapshot().image?.id),
                    extensionOpen: extensionPreference ?? (browser.viewport?.().width ?? 0) >= 1024,
                    canvas: null,
                    view: view.getSnapshot(),
                });
                const presentImage = (animate = false, snapPrevious = false) => {
                    const zoom = snapshot.view.zoom;
                    const size = snapshot.media.dimensions;
                    imageMotion.present(snapshot.view.enabled && zoom !== null && size
                        ? {
                            ...size,
                            zoom,
                            rotation: snapshot.view.rotation,
                            offset: snapshot.view.offset,
                        }
                        : null, animate, snapPrevious);
                };
                const listeners = new Set();
                const savePreferences = () => {
                    const { delay, loop, random } = slideshow.getSnapshot();
                    saveViewerPreferences(browser.preferences, {
                        delay,
                        loop,
                        random,
                        extensionOpen: extensionPreference,
                    });
                };
                let feedbackTimer;
                const syncSlideshow = () => {
                    if (snapshot.refreshFailed || positionBlocked(snapshot))
                        slideshow.stop();
                    if (snapshot.media.thumbnail.status === "failed" &&
                        snapshot.media.original.status === "failed")
                        slideshow.stop();
                    const next = slideshow.update(snapshot.position, snapshot.totalCount, snapshot.media.display !== "placeholder", snapshot.refreshing ||
                        !snapshot.totalCountKnown ||
                        interactionBusy() ||
                        imageMotion.busy() ||
                        browser.visibility?.visible() === false);
                    if (next === snapshot.slideshow)
                        return false;
                    snapshot = Object.freeze({ ...snapshot, slideshow: next });
                    return true;
                };
                let transactionDepth = 0;
                let publicationPending = false;
                const transaction = (update) => {
                    transactionDepth++;
                    try {
                        return update();
                    }
                    finally {
                        transactionDepth--;
                        if (!transactionDepth && publicationPending)
                            publishSession();
                    }
                };
                const publishSession = () => {
                    if (transactionDepth) {
                        publicationPending = true;
                        return;
                    }
                    publicationPending = false;
                    if (snapshot.status !== "open") {
                        for (const listener of listeners)
                            listener();
                        return;
                    }
                    transactionDepth++;
                    try {
                        do {
                            publicationPending = false;
                            const state = swipe?.getSnapshot() ?? snapshot.mainSwipe;
                            syncSlideshow();
                            const coordinates = swipe?.coordinates() ?? [state.coordinate];
                            const mainItems = coordinates.map((coordinate) => {
                                const delta = coordinate - state.coordinate;
                                const position = snapshot.totalCount
                                    ? ((((snapshot.position - 1 + delta) % snapshot.totalCount) +
                                        snapshot.totalCount) %
                                        snapshot.totalCount) +
                                        1
                                    : 0;
                                const image = collection.imageAt(position);
                                const content = snapshot.media.mainImages.find((item) => item.imageId === image?.id);
                                const primary = primaryFile(image);
                                const url = delta === 0 ? snapshot.media.url : (content?.url ?? null);
                                const dimensions = delta === 0
                                    ? snapshot.media.dimensions
                                    : (primary.dimensions ?? content ?? null);
                                const pose = !url
                                    ? null
                                    : delta === 0 && snapshot.view.zoom !== null
                                        ? {
                                            zoom: snapshot.view.zoom,
                                            rotation: snapshot.view.rotation,
                                            offset: snapshot.view.offset,
                                        }
                                        : (outgoingPoses.get(coordinate) ??
                                            view.selectionPose({
                                                canvas: snapshot.canvas,
                                                media: {
                                                    ...snapshot.media,
                                                    dimensions,
                                                    imageOperationsEnabled: dimensions !== null &&
                                                        primary.supportsImageOperations,
                                                },
                                            }));
                                return {
                                    coordinate,
                                    position,
                                    imageId: image?.id ?? null,
                                    title: image?.title ?? null,
                                    url,
                                    fallbackUrl: delta === 0
                                        ? snapshot.media.fallbackUrl
                                        : content?.fallbackUrl,
                                    pose: pose && dimensions ? { ...pose, ...dimensions } : null,
                                };
                            });
                            for (const coordinate of outgoingPoses.keys())
                                if (!state.active || !coordinates.includes(coordinate))
                                    outgoingPoses.delete(coordinate);
                            snapshot = Object.freeze({
                                ...snapshot,
                                mainSwipe: Object.freeze({
                                    ...state,
                                    items: Object.freeze(mainItems),
                                }),
                                filmstrip: filmstrip.update(snapshot.position, snapshot.totalCount, snapshot.canvas?.width ?? 0, (browser.viewport?.().width ?? 0) >= 1024, snapshot.controlsVisible &&
                                    snapshot.status === "open" &&
                                    ((browser.viewport?.().width ?? 0) >= 1024 ||
                                        !snapshot.information.visible), collection.imageAt, animateFilmstrip, snapshot.media.dimensions),
                            });
                            collection.setVisiblePositions(snapshot.filmstrip.items
                                .filter((item) => snapshot.filmstrip.visible &&
                                item.x < (snapshot.canvas?.width ?? 0) &&
                                item.x + item.width > 0)
                                .map((item) => item.position));
                        } while (publicationPending && snapshot.status === "open");
                    }
                    finally {
                        transactionDepth--;
                        animateFilmstrip = true;
                    }
                    for (const listener of listeners)
                        listener();
                };
                let selectionChanged = false;
                let notifiedMedia = snapshot.media;
                const onMedia = () => {
                    if (snapshot.status !== "open")
                        return;
                    const previous = notifiedMedia;
                    snapshot = Object.freeze({ ...snapshot, media: media.getSnapshot() });
                    const next = snapshot.media;
                    notifiedMedia = next;
                    const geometryChanged = selectionChanged ||
                        previous.imageOperationsEnabled !== next.imageOperationsEnabled ||
                        previous.dimensions?.width !== next.dimensions?.width ||
                        previous.dimensions?.height !== next.dimensions?.height;
                    if (geometryChanged) {
                        snapshot = Object.freeze({
                            ...snapshot,
                            view: view.update(snapshot, selectionChanged ? "selection" : "media"),
                        });
                        presentImage();
                    }
                    selectionChanged = false;
                    const mainChanged = geometryChanged ||
                        previous.url !== next.url ||
                        previous.fallbackUrl !== next.fallbackUrl ||
                        snapshot.mainSwipe.items.some((item) => {
                            const before = previous.mainImages.find((entry) => entry.imageId === item.imageId);
                            const after = next.mainImages.find((entry) => entry.imageId === item.imageId);
                            return (before?.url !== after?.url ||
                                before?.fallbackUrl !== after?.fallbackUrl ||
                                before?.width !== after?.width ||
                                before?.height !== after?.height);
                        });
                    if (mainChanged || transactionDepth || syncSlideshow())
                        publishSession();
                    else
                        for (const listener of listeners)
                            listener();
                };
                const unsubscribeMedia = media.subscribe(onMedia);
                const unsubscribeCollection = collection.subscribe(() => transaction(() => {
                    if (snapshot.status !== "open")
                        return;
                    const next = collection.getSnapshot();
                    if (snapshot.positionCheck &&
                        !next.positionCheck &&
                        next.image?.id === snapshot.image?.id) {
                        animateFilmstrip = false;
                    }
                    if (!positionBlocked(snapshot) && positionBlocked(next)) {
                        filmstripInput.discard();
                    }
                    if ((snapshot.refreshing && !next.refreshing) ||
                        next.collectionVersion !== snapshot.collectionVersion) {
                        input.interrupt();
                        filmstripInput.discard();
                        media.stopVideo();
                        slideshow.resetRound();
                    }
                    selectionChanged = next.image?.id !== snapshot.image?.id;
                    snapshot = Object.freeze({
                        ...snapshot,
                        ...next,
                        ratingEditable: writes.enabled && next.totalCountKnown,
                        oCountEditable: writes.oCountEnabled && next.totalCountKnown,
                        ratingWrite: writes.getSnapshot(next.image?.id),
                        oCountWrite: writes.getSnapshot(next.image?.id, "o_counter"),
                    });
                    if (!next.refreshing)
                        media.setDemand(collection.getMediaDemand());
                    publishSession();
                }));
                let writeRevision = 0;
                const unsubscribeWrites = writes.subscribe((_id, fields, committedField) => {
                    if (snapshot.status !== "open")
                        return;
                    if (fields)
                        collection.acceptMetadata(fields);
                    if (committedField &&
                        writeChangesBrowsingSet(snapshot.entry, committedField)) {
                        collection.refresh(snapshot.entry, `write:${++writeRevision}`);
                    }
                    snapshot = Object.freeze({
                        ...snapshot,
                        ratingWrite: writes.getSnapshot(snapshot.image?.id),
                        oCountWrite: writes.getSnapshot(snapshot.image?.id, "o_counter"),
                        resources: Object.freeze({
                            ...snapshot.resources,
                            metadataVersions: writes.versionCount(),
                        }),
                    });
                    publishSession();
                });
                let release = () => { };
                let releaseVisibility = () => { };
                const exitAbort = new AbortController();
                let finish;
                let resolveClosed = () => { };
                const closed = new Promise((resolve) => {
                    resolveClosed = resolve;
                });
                swipe = createMainSwipe({
                    boundary: browser.motion,
                    display: {
                        render(position) {
                            swipeTarget?.render(position);
                        },
                        animate(spring, done) {
                            if (!swipeTarget?.animate)
                                throw new Error("Main swipe animations are unavailable.");
                            const main = swipeTarget.animate(spring, done);
                            try {
                                const filmSpring = {
                                    ...spring,
                                    low: spring.low - swipeOrigin,
                                    high: spring.high - swipeOrigin,
                                };
                                const film = snapshot.filmstrip.visible
                                    ? filmstrip.animateShared(filmSpring, () => { })
                                    : null;
                                filmstripNative = film !== null;
                                film?.onFailure?.(() => {
                                    filmstripNative = false;
                                    filmstrip.presentShared(spring.sample(main.currentTime()).position - swipeOrigin);
                                });
                                return {
                                    currentTime: main.currentTime,
                                    cancel() {
                                        main.cancel();
                                        film?.cancel();
                                        filmstripNative = false;
                                    },
                                };
                            }
                            catch (error) {
                                main.cancel();
                                throw error;
                            }
                        },
                    },
                    observed(position, windowChanged) {
                        if (!filmstripNative || windowChanged)
                            filmstrip.presentShared(position - swipeOrigin);
                    },
                    begin() {
                        swipeOrigin = snapshot.mainSwipe.coordinate;
                        filmstrip.beginShared(snapshot.position, snapshot.totalCount);
                    },
                    commit(direction) {
                        if (direction > 0
                            ? snapshot.position === snapshot.totalCount
                            : snapshot.position === 1)
                            slideshow.stop();
                        const previous = snapshot.mainSwipe.items.find((item) => item.coordinate === snapshot.mainSwipe.coordinate);
                        if (previous?.pose)
                            outgoingPoses.set(previous.coordinate, previous.pose);
                        collection.select({
                            type: direction > 0 ? "next" : "previous",
                            source: "button",
                        });
                        filmstrip.retargetShared(snapshot.position, snapshot.totalCount, direction);
                    },
                    end() {
                        filmstrip.endShared();
                        animateFilmstrip = false;
                    },
                    changed() {
                        publishSession();
                        if (!publicationPending)
                            animateFilmstrip = true;
                    },
                });
                const information = createInformationMotion({
                    boundary: browser.motion,
                    open: snapshot.informationOpen,
                    changed() {
                        const state = information.snapshot();
                        snapshot = Object.freeze({
                            ...snapshot,
                            informationOpen: state.open,
                            information: {
                                ...state,
                                visible: (browser.viewport?.().width ?? 0) >= 1024
                                    ? state.open
                                    : state.visible,
                            },
                        });
                        collection.requireMetadata(state.open || state.visible);
                        publishSession();
                    },
                });
                const informationHeight = () => {
                    const height = browser.viewport?.().height ?? snapshot.canvas?.height ?? 0;
                    return Math.max(1, Math.min(height, Math.max(height * 0.4, 420)));
                };
                const pullDownHeight = () => Math.max(1, browser.viewport?.().height ?? snapshot.canvas?.height ?? 0);
                const pullDown = createPullDown({
                    boundary: browser.motion,
                    height: pullDownHeight,
                    width: () => snapshot.canvas?.width ?? 0,
                    commit: () => session.close("pull-down"),
                });
                const input = createImageInput({
                    boundary: browser.motion,
                    settle: () => imageMotion.settle(),
                    swipe,
                    pullDown: {
                        busy: () => pullDown.busy(),
                        height: pullDownHeight,
                        begin: () => pullDown.begin(),
                        move: (delta, velocity) => pullDown.move(delta, velocity),
                        release: (velocity) => pullDown.release(velocity),
                        interrupt: () => pullDown.interrupt(),
                    },
                    information: {
                        eligible: () => view.gestureEligibility(snapshot).vertical,
                        height: informationHeight,
                        begin: () => information.begin(),
                        move: (delta, velocity) => information.move(delta, velocity),
                        release: (velocity) => information.release(velocity),
                        interrupt: () => information.interrupt(),
                    },
                    edges: () => {
                        const edges = view.gestureEligibility(snapshot);
                        return {
                            width: edges.width,
                            previous: !positionBlocked(snapshot) &&
                                !snapshot.refreshing &&
                                snapshot.totalCountKnown &&
                                snapshot.totalCount > 1 &&
                                edges.previous,
                            next: !positionBlocked(snapshot) &&
                                !snapshot.refreshing &&
                                snapshot.totalCountKnown &&
                                snapshot.totalCount > 1 &&
                                edges.next,
                        };
                    },
                    pose: () => snapshot.view.zoom === null
                        ? null
                        : {
                            zoom: snapshot.view.zoom,
                            rotation: snapshot.view.rotation,
                            offset: snapshot.view.offset,
                        },
                    pinch: (from, zoom, anchor, translation) => {
                        clearTimeout(feedbackTimer);
                        view.pinch(snapshot, from, zoom, anchor, translation);
                        snapshot = Object.freeze({ ...snapshot, view: view.getSnapshot() });
                    },
                    pan: (offset) => {
                        view.pan(snapshot, offset);
                        snapshot = Object.freeze({ ...snapshot, view: view.getSnapshot() });
                    },
                    present: () => presentImage(),
                    publish: publishSession,
                    wheel: (event) => {
                        if (!Number.isFinite(event.deltaY))
                            return "invalid";
                        if (!event.deltaY)
                            return "ignored";
                        return session.dispatch({
                            type: event.deltaY < 0 ? "zoom-in" : "zoom-out",
                            source: "wheel",
                            anchor: event,
                        });
                    },
                    doubleTap: (anchor) => {
                        session.dispatch({ type: "double-zoom", source: "pointer", anchor });
                    },
                    singleTap: () => {
                        if (snapshot.status !== "open")
                            return;
                        const mobile = (browser.viewport?.().width ?? 0) < 1024;
                        if (mobile && snapshot.information.visible) {
                            information.set(false);
                            return;
                        }
                        snapshot = Object.freeze({
                            ...snapshot,
                            controlsVisible: !snapshot.controlsVisible,
                        });
                        publishSession();
                    },
                });
                const filmstripInput = createFilmstripInput({
                    boundary: browser.motion,
                    stride: () => snapshot.filmstrip.height * 0.75 + snapshot.filmstrip.gap,
                    beginTouch: () => {
                        slideshow.stop();
                        return filmstrip.beginTouch((position) => collection.select({ type: "jump", position, source: "position" }));
                    },
                    holdTouch: () => filmstrip.holdTouch(),
                    dragTouch: (coordinate) => filmstrip.dragTouch(coordinate),
                    endTouch: (immediate) => filmstrip.endTouch(immediate),
                    releaseTouch: (velocity, done) => filmstrip.releaseTouch(velocity, done),
                    width: () => snapshot.canvas?.width ?? 0,
                    pauseOriginals: (paused) => {
                        media.setFilmstripActive(paused);
                        media.setOriginalsPaused(paused);
                    },
                    select: (direction, steps) => {
                        animateFilmstrip =
                            animateFilmstrip &&
                                (direction === "next"
                                    ? steps <= snapshot.totalCount - snapshot.position
                                    : steps < snapshot.position);
                        collection.select({ type: direction, source: "wheel", steps });
                        if (!publicationPending)
                            animateFilmstrip = true;
                    },
                });
                interactionBusy = () => input.busy() || information.handling() || filmstripInput.active();
                const unsubscribeWheel = browser.motion?.subscribeInterruption?.(() => filmstripInput.discard(true));
                const session = {
                    attachVideoDisplay: media.attachVideoDisplay,
                    handleFilmstripInput: (event) => transaction(() => {
                        if (snapshot.status !== "open" ||
                            positionBlocked(snapshot) ||
                            snapshot.refreshing ||
                            !snapshot.totalCountKnown ||
                            !snapshot.filmstrip.visible ||
                            !input.allowCommand() ||
                            information.handling()) {
                            filmstripInput.discard();
                            return "ignored";
                        }
                        const result = filmstripInput.handle(event);
                        if (result === "accepted" && event.type === "wheel")
                            slideshow.stop();
                        if (syncSlideshow())
                            publishSession();
                        return result;
                    }),
                    handleInformationInput: (event) => {
                        if (snapshot.status !== "open" ||
                            (browser.viewport?.().width ?? 0) >= 1024)
                            return "ignored";
                        if (event.type === "pointerdown" &&
                            (!input.allowCommand() || information.handling()))
                            return "ignored";
                        const result = information.handle(event, informationHeight());
                        if (syncSlideshow())
                            publishSession();
                        return result;
                    },
                    handleInput: (event) => {
                        if ((filmstripInput.active() || information.handling()) &&
                            event.type !== "interrupt")
                            return "ignored";
                        filmstripInput.discard(event.type === "interrupt");
                        if (snapshot.status !== "open" ||
                            (snapshot.media.video.active &&
                                event.type !== "consume" &&
                                event.type !== "interrupt"))
                            return "ignored";
                        const result = input.handle(event);
                        if (syncSlideshow())
                            publishSession();
                        return result;
                    },
                    getSnapshot: () => {
                        // Diagnostic reads remain current even while background presentation
                        // is waiting for its frame. Notification comparisons use notifiedMedia.
                        const currentMedia = media.getSnapshot();
                        if (currentMedia !== snapshot.media)
                            snapshot = Object.freeze({ ...snapshot, media: currentMedia });
                        return snapshot;
                    },
                    attachInformationDisplay: (target) => snapshot.status === "open" ? information.attach(target) : () => { },
                    attachCloseDisplay: (target) => snapshot.status === "open" ? pullDown.attach(target) : () => { },
                    attachMainSwipeDisplay(target) {
                        if (snapshot.status !== "open")
                            return () => { };
                        swipeTarget = target;
                        target.render(snapshot.mainSwipe.coordinate);
                        return () => {
                            if (swipeTarget === target)
                                swipeTarget = null;
                        };
                    },
                    attachFullscreenTarget: (target) => snapshot.status === "open" ? browserActions.attach(target) : () => { },
                    whenClosed: () => closed,
                    attachFilmstripDisplay: (target) => snapshot.status === "open" ? filmstrip.attach(target) : () => { },
                    attachImageDisplay: (target) => snapshot.status === "open" ? imageMotion.attach(target) : () => { },
                    subscribe(listener) {
                        listeners.add(listener);
                        return () => {
                            listeners.delete(listener);
                        };
                    },
                    dispatch(command) {
                        return transaction(() => {
                            if (snapshot.status !== "open")
                                return "ignored";
                            if ((snapshot.refreshFailed ||
                                snapshot.initialLoadFailed ||
                                !snapshot.totalCountKnown) &&
                                snapshot.dataStatus === "failed" &&
                                ![
                                    "close",
                                    "retry-data",
                                    "measure-canvas",
                                    "set-visible-media",
                                    "set-originals-paused",
                                ].includes(command.type))
                                return "ignored";
                            if (positionBlocked(snapshot) &&
                                [
                                    "next",
                                    "previous",
                                    "jump",
                                    "select-filmstrip",
                                    "toggle-slideshow",
                                ].includes(command.type))
                                return "ignored";
                            if ((snapshot.refreshing || !snapshot.totalCountKnown) &&
                                [
                                    "next",
                                    "previous",
                                    "jump",
                                    "select-filmstrip",
                                    "set-rating",
                                    "retry-o-count",
                                    "increment-o-count",
                                    "decrement-o-count",
                                    "reset-o-count",
                                    "play-video",
                                    "toggle-slideshow",
                                ].includes(command.type))
                                return "ignored";
                            if (["play-video", "retry-media", "retry-data"].includes(command.type) &&
                                !input.allowActivation())
                                return "ignored";
                            if (command.type === "set-visible-media")
                                return media.setVisibleMedia(command.imageIds);
                            if (command.type === "set-originals-paused")
                                return media.setOriginalsPaused(command.paused);
                            if (command.type === "select-filmstrip") {
                                if (!Number.isSafeInteger(command.position) ||
                                    command.position < 1 ||
                                    command.position > snapshot.totalCount)
                                    return "invalid";
                                if (command.position === snapshot.position)
                                    return "ignored";
                            }
                            if (command.type !== "close" &&
                                command.type !== "measure-canvas" &&
                                (!input.allowCommand() ||
                                    filmstripInput.active() ||
                                    information.handling()))
                                return "ignored";
                            filmstripInput.discard();
                            if (command.type === "toggle-slideshow") {
                                if (!snapshot.slideshow.playing && snapshot.totalCount > 1)
                                    media.stopVideo();
                                const result = slideshow.toggle();
                                publishSession();
                                return result;
                            }
                            if (command.type === "set-slideshow-delay") {
                                const result = slideshow.setDelay(command.value);
                                if (result === "accepted")
                                    savePreferences();
                                publishSession();
                                return result;
                            }
                            if (command.type === "toggle-slideshow-loop") {
                                slideshow.toggleLoop();
                                savePreferences();
                                publishSession();
                                return "accepted";
                            }
                            if (command.type === "toggle-slideshow-random") {
                                slideshow.toggleRandom();
                                savePreferences();
                                publishSession();
                                return "accepted";
                            }
                            if (command.type === "play-video") {
                                const result = media.playVideo();
                                if (result === "accepted") {
                                    slideshow.stop();
                                    publishSession();
                                }
                                return result;
                            }
                            if (command.type === "stop-video")
                                return media.stopVideo();
                            if (command.type === "download-original")
                                return browserActions.download(primaryFileDownload(snapshot.image));
                            if (command.type === "dismiss-browser-error") {
                                browserActions.dismissError();
                                return "accepted";
                            }
                            if (command.type === "toggle-fullscreen")
                                return browserActions.toggle();
                            if (command.type === "retry-o-count") {
                                return snapshot.image && writes.retryOCount(snapshot.image.id)
                                    ? "accepted"
                                    : "ignored";
                            }
                            if (command.type === "increment-o-count" ||
                                command.type === "decrement-o-count" ||
                                command.type === "reset-o-count") {
                                const image = snapshot.image;
                                if (!image ||
                                    !writes.oCountEnabled ||
                                    image.o_counter == null ||
                                    !writes.canSubmitOCount(image.id))
                                    return "ignored";
                                if (command.type !== "increment-o-count" && image.o_counter === 0)
                                    return "ignored";
                                writes.submitOCount(image, command.type === "increment-o-count"
                                    ? "increment"
                                    : command.type === "decrement-o-count"
                                        ? "decrement"
                                        : "reset");
                                return "accepted";
                            }
                            if (command.type === "set-rating") {
                                const image = snapshot.image;
                                if (!image || !writes.enabled || image.rating100 === undefined)
                                    return "ignored";
                                if (command.value !== "" &&
                                    (!/^\d+(?:\.\d{1,2})?$/.test(command.value) ||
                                        Number(command.value) > (command.system === "stars" ? 5 : 10)))
                                    return "invalid";
                                const rating100 = command.value === ""
                                    ? null
                                    : Math.round(Number(command.value) *
                                        (command.system === "stars" ? 20 : 10));
                                if (rating100 !== null &&
                                    (!Number.isFinite(rating100) ||
                                        rating100 < 1 ||
                                        rating100 > 100))
                                    return "invalid";
                                writes.submit(image, rating100);
                                return "accepted";
                            }
                            if (isImageViewCommand(command)) {
                                const result = view.dispatch(command, snapshot);
                                if (result === "accepted") {
                                    if (command.type !== "toggle-zoom-lock")
                                        slideshow.restart();
                                    snapshot = Object.freeze({
                                        ...snapshot,
                                        view: view.getSnapshot(),
                                    });
                                    presentImage(command.type !== "toggle-zoom-lock", command.type === "set-rotation");
                                    clearTimeout(feedbackTimer);
                                    feedbackTimer = setTimeout(() => {
                                        if (snapshot.status !== "open")
                                            return;
                                        snapshot = Object.freeze({
                                            ...snapshot,
                                            view: view.clearFeedback(),
                                        });
                                        publishSession();
                                    }, 1500);
                                    publishSession();
                                }
                                return result;
                            }
                            if (command.type === "toggle-extension") {
                                extensionPreference = !snapshot.extensionOpen;
                                snapshot = Object.freeze({
                                    ...snapshot,
                                    extensionOpen: extensionPreference,
                                });
                                savePreferences();
                                publishSession();
                                return "accepted";
                            }
                            if (command.type === "retry-media")
                                return media.retry(command.target);
                            if (command.type === "measure-canvas") {
                                if (![command.width, command.height].every((value) => Number.isFinite(value) && value >= 0))
                                    return "invalid";
                                const extensionOpen = extensionPreference ??
                                    (browser.viewport?.().width ?? 0) >= 1024;
                                if (snapshot.canvas?.width === command.width &&
                                    snapshot.canvas.height === command.height &&
                                    snapshot.extensionOpen === extensionOpen)
                                    return "ignored";
                                const continueImageMotion = imageMotion.busy();
                                input.interrupt({ settleImageMotion: !continueImageMotion });
                                snapshot = Object.freeze({
                                    ...snapshot,
                                    extensionOpen,
                                    canvas: Object.freeze({
                                        width: command.width,
                                        height: command.height,
                                    }),
                                });
                                snapshot = Object.freeze({
                                    ...snapshot,
                                    view: view.update(snapshot, "geometry"),
                                });
                                presentImage(continueImageMotion);
                                publishSession();
                                return "accepted";
                            }
                            if (command.type === "toggle-information") {
                                information.set(!snapshot.informationOpen);
                                return "accepted";
                            }
                            if (command.type === "select-filmstrip") {
                                slideshow.stop();
                                return collection.select({
                                    type: "jump",
                                    position: command.position,
                                    source: "position",
                                });
                            }
                            if (command.type !== "close") {
                                const stopSlideshow = command.type === "jump" ||
                                    (command.type === "next" &&
                                        snapshot.position === snapshot.totalCount) ||
                                    (command.type === "previous" && snapshot.position === 1);
                                animateFilmstrip = animateFilmstrip && !stopSlideshow;
                                const result = collection.select(command);
                                if (!publicationPending)
                                    animateFilmstrip = true;
                                if (result === "accepted" && stopSlideshow) {
                                    slideshow.stop();
                                    publishSession();
                                }
                                return result;
                            }
                            session.close(command.source === "button" ? "button" : "escape");
                            return "accepted";
                        });
                    },
                    close(reason) {
                        const immediate = [
                            "navigation",
                            "unmount",
                            "error",
                            "history",
                        ].includes(reason);
                        if (snapshot.status === "closed") {
                            if (immediate && settlingSession === session)
                                pending = null;
                            return;
                        }
                        if (snapshot.status === "closing") {
                            if (immediate) {
                                pending = null;
                                exitAbort.abort();
                                finish?.();
                            }
                            return;
                        }
                        settling = true;
                        slideshow.stop();
                        settlingSession = session;
                        unsubscribeMedia();
                        unsubscribeCollection();
                        unsubscribeWrites();
                        unsubscribeWheel?.();
                        releaseVisibility();
                        filmstripInput.dispose();
                        input.dispose();
                        information.dispose();
                        swipe?.dispose();
                        swipeTarget = null;
                        imageMotion.dispose();
                        filmstrip.dispose();
                        const browserCompletion = browserActions.stop();
                        clearTimeout(feedbackTimer);
                        media.stop(!immediate && (reason === "pull-down" || pullDown.hasDisplay())
                            ? {
                                mainImageIds: snapshot.mainSwipe.items.flatMap((item) => item.imageId ? [item.imageId] : []),
                                thumbnailIds: snapshot.filmstrip.visible
                                    ? snapshot.filmstrip.items.flatMap((item) => item.imageId ? [item.imageId] : [])
                                    : [],
                            }
                            : undefined);
                        collection.stop();
                        snapshot = Object.freeze({
                            ...snapshot,
                            ...collection.getSnapshot(),
                            status: "closing",
                            slideshow: slideshow.getSnapshot(),
                            mainSwipe: Object.freeze({
                                ...snapshot.mainSwipe,
                                active: false,
                                settling: false,
                            }),
                            media: media.getSnapshot(),
                        });
                        if (immediate)
                            pending = null;
                        const drain = () => {
                            settling = false;
                            settlingSession = null;
                            const next = pending;
                            pending = null;
                            if (next)
                                controller.open(next.entry, next.imageId);
                            resolveClosed();
                        };
                        finish = () => {
                            if (snapshot.status === "closed")
                                return;
                            pullDown.dispose();
                            media.dispose();
                            collection.dispose();
                            snapshot = Object.freeze({
                                ...snapshot,
                                ...collection.getSnapshot(),
                                status: "closed",
                                media: media.getSnapshot(),
                                mainSwipe: Object.freeze({
                                    ...snapshot.mainSwipe,
                                    items: Object.freeze([]),
                                }),
                                filmstrip: filmstrip.getSnapshot(),
                            });
                            if (active === session)
                                active = null;
                            let completion;
                            try {
                                completion = release(exitAbort.signal.aborted ? "unmount" : reason);
                            }
                            catch {
                                completion = undefined;
                            }
                            for (const listener of listeners)
                                listener();
                            listeners.clear();
                            publish();
                            if (completion || browserCompletion)
                                void Promise.allSettled([completion, browserCompletion]).then(drain);
                            else
                                drain();
                        };
                        for (const listener of listeners)
                            listener();
                        if (snapshot.status === "closed")
                            return;
                        if (!immediate && (reason === "pull-down" || pullDown.hasDisplay())) {
                            pullDown.exit(finish);
                        }
                        else if (!immediate && lifecycle.exit) {
                            try {
                                void lifecycle
                                    .exit(snapshot, exitAbort.signal)
                                    .then(finish, finish);
                            }
                            catch {
                                finish();
                            }
                        }
                        else
                            finish();
                    },
                };
                refreshers.set(session, collection.refresh.bind(collection));
                active = session;
                releaseVisibility =
                    browser.visibility?.subscribe(() => publishSession()) ?? (() => { });
                try {
                    release = browser.acquire(session);
                }
                catch {
                    session.close("error");
                    return { status: "invalid" };
                }
                media.setDemand(collection.getMediaDemand());
                collection.requireMetadata(snapshot.informationOpen);
                collection.start();
                publish();
                return { status: "accepted", session };
            },
        };
        return controller;
    }

    function createBrowserCloseDisplay(node, reducedMotion) {
        const targets = () => [
            {
                selector: ".glide-main-canvas",
                x: 0,
                y: node.ownerDocument.defaultView?.innerHeight ?? 0,
                main: true,
            },
            { selector: ".glide-viewer-backdrop", x: 0, y: 0 },
            { selector: ".glide-information-panel", fadeOnly: true },
            { selector: ".glide-top-toolbar-wrapper", x: 0, y: -10 },
            { selector: ".glide-nav-left", x: -10, y: 0 },
            { selector: ".glide-nav-right", x: 10, y: 0 },
            { selector: ".glide-filmstrip", x: 0, y: 10 },
        ];
        const style = (target, progress) => ({
            opacity: String(1 - progress),
            ...("fadeOnly" in target
                ? {}
                : {
                    transform: `translate3d(${target.x * progress}px, ${target.y * progress}px, 0)${target.main ? ` scale(${reducedMotion() ? 1 : 1 - 0.5 * progress})` : ""}`,
                }),
        });
        return {
            render(progress) {
                node.classList.toggle("glide-close-motion", progress !== 0);
                for (const target of targets()) {
                    const element = node.querySelector(target.selector);
                    if (!element)
                        continue;
                    const values = style(target, progress);
                    element.style.opacity = progress === 0 ? "" : values.opacity;
                    if (values.transform !== undefined)
                        element.style.transform = progress === 0 ? "" : values.transform;
                }
            },
            animate(spring, finish) {
                if (!node.ownerDocument.defaultView?.CSS?.supports("animation-timing-function", spring.easing))
                    throw new Error("Close animations are unavailable.");
                const effects = [];
                const startTime = node.ownerDocument.timeline.currentTime;
                node.classList.add("glide-close-motion");
                try {
                    for (const target of targets()) {
                        const element = node.querySelector(target.selector);
                        if (!element || element.hidden)
                            continue;
                        const effect = element.animate([style(target, spring.low), style(target, spring.high)], {
                            duration: spring.duration,
                            easing: spring.easing,
                            fill: "both",
                        });
                        effect.startTime = startTime;
                        effects.push(effect);
                    }
                    const clock = effects[0];
                    if (!clock)
                        throw new Error("Close presentation targets are unavailable.");
                    clock.onfinish = finish;
                    clock.oncancel = finish;
                    return {
                        currentTime: () => typeof clock.currentTime === "number" ? clock.currentTime : 0,
                        cancel() {
                            clock.onfinish = null;
                            clock.oncancel = null;
                            for (const effect of effects)
                                effect.cancel();
                        },
                    };
                }
                catch (error) {
                    for (const effect of effects)
                        effect.cancel();
                    throw error;
                }
            },
        };
    }

    function bindCanvasInput(node, session) {
        const window = node.ownerDocument.defaultView;
        if (!window)
            return () => { };
        const active = new Set();
        let rect = node.getBoundingClientRect();
        const control = (event) => event.target instanceof window.Element &&
            !!event.target.closest("button, input, textarea, select, a, [contenteditable='true'], [data-glide-pointer-owner], video");
        const point = (event) => ({
            x: event.clientX - rect.left - rect.width / 2,
            y: event.clientY - rect.top - rect.height / 2,
        });
        const surface = node.closest(".glide-image-viewer") ?? node;
        const consume = (event) => {
            if (control(event))
                session.handleInput({ type: "consume" });
        };
        const consumeKey = (event) => {
            if (event instanceof window.KeyboardEvent &&
                (event.key === "Enter" || event.key === " "))
                consume(event);
        };
        const down = (event) => {
            if (control(event))
                return;
            rect = node.getBoundingClientRect();
            const result = session.handleInput({
                type: "pointerdown",
                pointerId: event.pointerId,
                pointerType: event.pointerType === "touch"
                    ? "touch"
                    : event.pointerType === "pen"
                        ? "pen"
                        : "mouse",
                button: event.button,
                ...point(event),
            });
            if (result !== "accepted")
                return;
            active.delete(event.pointerId);
            active.add(event.pointerId);
            if (active.size > 2) {
                const stale = active.values().next().value;
                if (stale !== undefined) {
                    active.delete(stale);
                    if (node.hasPointerCapture?.(stale))
                        node.releasePointerCapture(stale);
                }
            }
            event.preventDefault();
            if (event.isTrusted && typeof node.setPointerCapture === "function") {
                try {
                    node.setPointerCapture(event.pointerId);
                }
                catch {
                    /* Window listeners retain the accepted pointer. */
                }
            }
        };
        const update = (event) => {
            if (!active.has(event.pointerId))
                return;
            session.handleInput({
                type: event.type === "pointerup" ? "pointerup" : "pointermove",
                pointerId: event.pointerId,
                pointerType: event.pointerType === "touch"
                    ? "touch"
                    : event.pointerType === "pen"
                        ? "pen"
                        : "mouse",
                ...point(event),
            });
            event.preventDefault();
            if (event.type === "pointerup")
                active.delete(event.pointerId);
        };
        const cancel = (event) => {
            if (!active.has(event.pointerId))
                return;
            session.handleInput({
                type: event.type === "pointercancel" ? "pointercancel" : "lostpointercapture",
                pointerId: event.pointerId,
            });
            active.clear();
        };
        const wheel = (event) => {
            if (control(event))
                return;
            rect = node.getBoundingClientRect();
            session.handleInput({
                type: "wheel",
                deltaY: event.deltaY,
                ...point(event),
            });
            event.preventDefault();
        };
        surface.addEventListener("pointerdown", consume, true);
        surface.addEventListener("keydown", consumeKey, true);
        node.addEventListener("pointerdown", down);
        node.addEventListener("wheel", wheel, { passive: false });
        window.addEventListener("pointermove", update, { passive: false });
        window.addEventListener("pointerup", update, { passive: false });
        window.addEventListener("pointercancel", cancel);
        node.addEventListener("lostpointercapture", cancel);
        return () => {
            surface.removeEventListener("pointerdown", consume, true);
            surface.removeEventListener("keydown", consumeKey, true);
            node.removeEventListener("pointerdown", down);
            node.removeEventListener("wheel", wheel);
            window.removeEventListener("pointermove", update);
            window.removeEventListener("pointerup", update);
            window.removeEventListener("pointercancel", cancel);
            node.removeEventListener("lostpointercapture", cancel);
            for (const id of active) {
                if (node.hasPointerCapture?.(id))
                    node.releasePointerCapture(id);
            }
            active.clear();
        };
    }

    /** Translates page panels and unscaled media controls from one shared timeline. */
    function createBrowserMainSwipeDisplay() {
        const nodes = new Map();
        let width = 0;
        let logical = 0;
        let rendered = 0;
        let feedback = null;
        let overlay = null;
        let active = null;
        const start = (node, coordinate, spring) => {
            if (!node.ownerDocument.defaultView?.CSS.supports("animation-timing-function", spring.easing))
                throw new Error("linear() is unavailable.");
            const animation = node.animate([
                { transform: transform(coordinate, spring.low) },
                { transform: transform(coordinate, spring.high) },
            ], { duration: spring.duration, easing: spring.easing, fill: "both" });
            animation.startTime = node.ownerDocument.timeline.currentTime;
            return animation;
        };
        const transform = (coordinate, progress) => `translate3d(${(coordinate - progress) * width}px, 0, 0)`;
        const display = {
            render(progress) {
                rendered = progress;
                for (const [coordinate, node] of nodes)
                    node.style.transform = transform(coordinate, progress);
                if (feedback)
                    feedback.style.transform = transform(logical, progress);
                if (overlay)
                    overlay.style.transform = transform(logical, progress);
            },
            animate(spring, finish) {
                const effects = new Map();
                try {
                    for (const [coordinate, node] of nodes)
                        effects.set(node, start(node, coordinate, spring));
                    if (feedback)
                        effects.set(feedback, start(feedback, logical, spring));
                    if (overlay)
                        effects.set(overlay, start(overlay, logical, spring));
                    // Feedback stays mounted while the finite page window moves.
                    const clock = (feedback ? effects.get(feedback) : null) ??
                        effects.values().next().value;
                    if (!clock)
                        throw new Error("Main swipe panels are unavailable.");
                    const running = { spring, effects, clock };
                    active = running;
                    clock.onfinish = finish;
                    return {
                        currentTime: () => typeof clock.currentTime === "number" ? clock.currentTime : 0,
                        cancel() {
                            clock.onfinish = null;
                            for (const effect of effects.values())
                                effect.cancel();
                            effects.clear();
                            if (active === running)
                                active = null;
                        },
                    };
                }
                catch (error) {
                    for (const effect of effects.values())
                        effect.cancel();
                    throw error;
                }
            },
        };
        return {
            display,
            configure(canvasWidth, coordinate) {
                width = canvasWidth;
                logical = coordinate;
                display.render(rendered);
            },
            register(coordinate, node) {
                if (node) {
                    nodes.set(coordinate, node);
                    node.style.transform = transform(coordinate, rendered);
                    if (active && !active.effects.has(node)) {
                        const effect = start(node, coordinate, active.spring);
                        effect.startTime = active.clock.startTime;
                        active.effects.set(node, effect);
                    }
                }
                else {
                    const previous = nodes.get(coordinate);
                    if (previous && active) {
                        const effect = active.effects.get(previous);
                        if (effect !== active.clock) {
                            effect?.cancel();
                            active.effects.delete(previous);
                        }
                    }
                    nodes.delete(coordinate);
                }
            },
            feedback(node) {
                feedback = node;
                if (node)
                    node.style.transform = transform(logical, rendered);
            },
            overlay(node) {
                overlay = node;
                if (node)
                    node.style.transform = transform(logical, rendered);
            },
        };
    }

    const maxSeedImages = 1000;
    function validVariables(variables) {
        if (!variables || typeof variables !== "object")
            return false;
        const filter = variables.filter;
        if (!filter || typeof filter !== "object")
            return false;
        return (Number.isSafeInteger(filter.page) &&
            filter.page >= 1 &&
            Number.isSafeInteger(filter.per_page) &&
            filter.per_page >= 1);
    }
    function makeEntry(seed) {
        if (!seed.listId ||
            !seed.kind ||
            !validVariables(seed.variables) ||
            (!Number.isInteger(seed.totalCount) && seed.totalCount !== null) ||
            !Array.isArray(seed.images) ||
            seed.images.length > maxSeedImages ||
            (seed.imageOffset !== undefined &&
                (!Number.isSafeInteger(seed.imageOffset) || seed.imageOffset < 0)) ||
            (seed.targetPosition !== undefined &&
                (!Number.isSafeInteger(seed.targetPosition) ||
                    seed.targetPosition < 1)) ||
            (seed.source !== undefined && seed.source.scopeId !== seed.listId))
            return null;
        return {
            source: seed.source,
            listId: seed.listId,
            generation: 1,
            kind: seed.kind,
            variables: seed.variables,
            totalCount: seed.totalCount,
            images: seed.images,
            imageOffset: seed.imageOffset,
            verifyPosition: seed.verifyPosition,
            targetPosition: seed.targetPosition,
            intent: seed.intent,
        };
    }
    function seedFromEntry(entry, imageId, lifetime) {
        return {
            lifetime,
            source: entry.source,
            listId: entry.listId,
            kind: entry.kind,
            variables: entry.variables,
            totalCount: entry.totalCount,
            images: entry.images,
            imageId,
            imageOffset: entry.imageOffset,
            verifyPosition: entry.verifyPosition,
            targetPosition: entry.targetPosition,
            intent: entry.intent,
        };
    }
    function createEntryCoordinator(port) {
        function open(seed, fallback) {
            if (seed.lifetime && !seed.lifetime.active)
                return "ignored";
            const entry = makeEntry(seed);
            if (!entry) {
                fallback?.();
                return "invalid";
            }
            let status;
            try {
                status = port.open(entry, seed.imageId ?? "").status;
            }
            catch {
                status = "invalid";
            }
            if (status === "invalid")
                fallback?.();
            return status;
        }
        function refresh(seed, changeKey) {
            if (seed.lifetime && !seed.lifetime.active)
                return "ignored";
            const entry = makeEntry(seed);
            return entry ? port.refresh(entry, changeKey) : "invalid";
        }
        function register(listId) {
            let active = true;
            return {
                listId,
                get active() {
                    return active;
                },
                activate() {
                    active = true;
                },
                close() {
                    if (!active)
                        return;
                    active = false;
                    port.closeEntry(listId);
                },
            };
        }
        function registerAdapter(adapter) {
            return {
                open(event) {
                    const seed = adapter.toSeed(event);
                    if (!seed) {
                        adapter.fallback(event);
                        return "invalid";
                    }
                    return open(seed, () => adapter.fallback(event));
                },
            };
        }
        return {
            getCurrentEntry: port.getCurrentEntry,
            register,
            registerAdapter,
            open,
            refresh,
            closeEntry(listId) {
                if (listId)
                    port.closeEntry(listId);
            },
        };
    }

    /** Transform host element outputs without invoking child components. */
    function createChildMapper(React) {
        function map(node, transform) {
            return React.Children.map(node, (child) => {
                if (!React.isValidElement(child))
                    return child;
                const element = child.props.children === undefined
                    ? child
                    : React.cloneElement(child, {
                        children: map(child.props.children, transform),
                    });
                return transform(element);
            });
        }
        return map;
    }

    /** Adapt the public route/module outputs without reading React.lazy internals. */
    function installGalleryDetailEntries(api, entries) {
        const React = api.React;
        const map = createChildMapper(React);
        let sequence = 0;
        const ChapterScope = React.createContext(null);
        const chapterAdapter = entries.registerAdapter({
            toSeed: ({ source, lifetime, gallery, position }) => {
                const chapters = gallery.chapters.filter((chapter) => chapter.image_index === position);
                if (!source ||
                    chapters.length !== 1 ||
                    !Number.isSafeInteger(position) ||
                    position < 1 ||
                    typeof api.ReactDOM?.createPortal !== "function")
                    return null;
                return {
                    lifetime: lifetime ?? undefined,
                    source: { ...source, chapterId: chapters[0]?.id },
                    listId: source.scopeId,
                    kind: "gallery",
                    intent: "chapter",
                    targetPosition: position,
                    totalCount: null,
                    images: [],
                    variables: {
                        filter: { page: 1, per_page: 50, sort: "path", direction: "ASC" },
                        image_filter: {
                            galleries: { value: [gallery.id], modifier: "INCLUDES" },
                        },
                    },
                };
            },
            fallback: (event) => event.fallback(),
        });
        const sceneAdapter = entries.registerAdapter({
            toSeed: ({ source, lifetime, photos, index }) => {
                const selected = photos?.[index];
                if (!photos ||
                    !selected?.key ||
                    !Number.isSafeInteger(index) ||
                    index < 0 ||
                    typeof api.ReactDOM?.createPortal !== "function")
                    return null;
                const perPage = Math.min(1000, photos.length);
                const page = Math.floor(index / perPage) + 1;
                const first = (page - 1) * perPage;
                const images = photos.slice(first, first + perPage).map((photo) => ({
                    id: photo.key,
                    paths: { thumbnail: photo.src },
                    visual_files: [
                        {
                            __typename: "ImageFile",
                            width: photo.width,
                            height: photo.height,
                        },
                    ],
                }));
                return {
                    lifetime,
                    source,
                    listId: source.scopeId,
                    kind: "gallery",
                    intent: "scene-image",
                    targetPosition: index + 1,
                    totalCount: photos.length,
                    images,
                    variables: {
                        filter: {
                            page,
                            per_page: perPage,
                            sort: "path",
                            direction: "ASC",
                        },
                        image_filter: {
                            galleries: {
                                value: [source.galleryId ?? ""],
                                modifier: "INCLUDES",
                            },
                        },
                    },
                };
            },
            fallback: (event) => event.fallback(),
        });
        function useLifetime(source) {
            const lifetime = React.useMemo(() => source ? { source, lifetime: entries.register(source.scopeId) } : null, [source]);
            React.useEffect(() => {
                lifetime?.lifetime.activate();
                return () => {
                    lifetime?.lifetime.close();
                };
            }, [lifetime]);
            return lifetime;
        }
        function useRevision(source, revision) {
            const previous = React.useRef(revision);
            React.useEffect(() => {
                const entry = entries.getCurrentEntry();
                if (source &&
                    entry?.listId === source.scopeId &&
                    previous.current !== revision)
                    entries.refresh({
                        source: entry.source,
                        listId: entry.listId,
                        kind: entry.kind,
                        variables: entry.variables,
                        totalCount: entry.totalCount,
                        images: entry.images,
                        imageOffset: entry.imageOffset,
                        targetPosition: entry.targetPosition,
                        intent: entry.intent,
                    }, revision);
                previous.current = revision;
            }, [source, revision]);
        }
        function ChapterPage({ element }) {
            const lifetime = React.useContext(ChapterScope);
            const source = lifetime?.source ?? null;
            const gallery = element.props.gallery;
            useRevision(source, `gallery-count:${gallery.image_count}`);
            const content = element.type(element.props);
            return map(content, (panel) => {
                if (panel.props.gallery !== gallery ||
                    typeof panel.props.onClickChapter !== "function")
                    return panel;
                const native = panel.props.onClickChapter;
                return React.cloneElement(panel, {
                    onClickChapter: (position) => {
                        chapterAdapter.open({
                            source,
                            lifetime: lifetime?.lifetime ?? null,
                            gallery,
                            position,
                            fallback: () => native(position),
                        });
                    },
                });
            });
        }
        function wrapLoader(render) {
            return function ChapterLoader(props) {
                const content = render(props);
                const element = React.isValidElement(content)
                    ? content
                    : null;
                const gallery = element?.props.gallery;
                const match = props.match;
                const id = match?.params?.id ?? gallery?.id;
                const source = React.useMemo(() => id
                    ? {
                        scopeId: `glide-chapter-${++sequence}`,
                        kind: "gallery_chapter",
                        galleryId: id,
                    }
                    : null, [id]);
                const lifetime = useLifetime(source);
                return (React.createElement(ChapterScope.Provider, { value: lifetime }, element &&
                    gallery?.id === id &&
                    typeof element.type === "function" ? (React.createElement(ChapterPage, { element: element })) : (content)));
            };
        }
        const loaders = new WeakMap();
        const routes = new WeakMap();
        const load = api.loadableComponents?.Galleries;
        if (load)
            api.patch.instead("App", (props, second, third) => {
                const next = (typeof second === "function" ? second : third);
                return map(next(props, typeof second === "function" ? undefined : second), (route) => {
                    const original = route.props.component;
                    if (route.props.path !== "/galleries" ||
                        !original ||
                        (typeof original !== "object" && typeof original !== "function"))
                        return route;
                    let wrapped = routes.get(original);
                    if (!wrapped) {
                        wrapped = React.lazy(() => load()
                            .then((module) => ({
                            default: function ChapterRoutes(props) {
                                return map(module.default(props), (route) => {
                                    if (route.props.path !== "/galleries/:id/:tab?" ||
                                        typeof route.props.component !== "function")
                                        return route;
                                    const render = route.props.component;
                                    let wrapped = loaders.get(render);
                                    if (!wrapped) {
                                        wrapped = wrapLoader(render);
                                        loaders.set(render, wrapped);
                                    }
                                    return React.cloneElement(route, { component: wrapped });
                                });
                            },
                        }))
                            .catch(() => ({ default: original })));
                        routes.set(original, wrapped);
                    }
                    return React.cloneElement(route, { component: wrapped });
                });
            });
        function ScenePhotos({ render, props, lifetime, }) {
            const source = lifetime.source;
            const content = render(props);
            let photos;
            const mapped = map(content, (grid) => {
                if (!Array.isArray(grid.props.photos) ||
                    typeof grid.props.onClick !== "function")
                    return grid;
                photos = grid.props.photos;
                // The host owns the full live array. The callback holds only a weak reference;
                // the controller receives a copied, bounded segment at the time of the gesture.
                const live = new WeakRef(photos);
                const native = grid.props.onClick;
                return React.cloneElement(grid, {
                    onClick: (event, value) => {
                        if (!lifetime.lifetime.active)
                            return;
                        const index = value.index;
                        sceneAdapter.open({
                            source,
                            lifetime: lifetime.lifetime,
                            photos: live.deref(),
                            index,
                            fallback: () => native(event, value),
                        });
                    },
                });
            });
            // A scalar digest observes an actual host result change without retaining IDs.
            let hash = 2166136261;
            for (const photo of photos ?? []) {
                hash = Math.imul(hash ^ photo.key.length, 16777619);
                for (const char of photo.key)
                    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
            }
            useRevision(source, `scene-photos:${photos?.length}:${hash}`);
            return mapped;
        }
        const loadViewer = api.loadableComponents?.GalleryViewer;
        if (loadViewer) {
            const load = loadViewer;
            const viewers = new WeakMap();
            function SceneTab({ props, next, second, }) {
                const scene = props.scene;
                const galleryId = scene?.galleries?.length === 1 ? scene.galleries[0]?.id : undefined;
                const source = React.useMemo(() => scene?.id && galleryId
                    ? {
                        scopeId: `glide-scene-gallery-${++sequence}`,
                        kind: "scene_gallery",
                        entityId: scene.id,
                        galleryId,
                    }
                    : null, [scene?.id, galleryId]);
                const lifetime = useLifetime(source);
                const content = next(props, second);
                if (!source)
                    return content;
                return map(content, (element) => {
                    if (element.props.galleryId !== galleryId ||
                        (typeof element.type !== "function" &&
                            typeof element.type !== "object"))
                        return element;
                    let wrapped = viewers.get(element.type);
                    if (!wrapped) {
                        const original = element.type;
                        wrapped = React.lazy(() => load()
                            .then((module) => ({
                            default: function SceneViewer({ lifetime, ...props }) {
                                return (React.createElement(ScenePhotos, { render: module.default, props: props, lifetime: lifetime }));
                            },
                        }))
                            .catch(() => ({ default: original })));
                        viewers.set(element.type, wrapped);
                    }
                    return React.createElement(wrapped, {
                        ...element.props,
                        lifetime,
                        key: element.key,
                    });
                });
            }
            api.patch.instead("ScenePage.TabContent", (props, second, third) => (React.createElement(SceneTab, { props: props, next: (typeof second === "function" ? second : third), second: typeof second === "function" ? undefined : second })));
        }
    }

    /** Capture gallery gestures without borrowing the native lightbox's state or pager. */
    function installGalleryEntries(api, entries, EntitySource) {
        const React = api.React;
        const mapChildren = createChildMapper(React);
        const Scope = React.createContext(null);
        let sequence = 0;
        const galleryAdapter = entries.registerAdapter({
            toSeed: ({ source, lifetime, gallery, index, intent }) => {
                if (!source ||
                    typeof api.ReactDOM?.createPortal !== "function" ||
                    !gallery.id ||
                    !Number.isSafeInteger(index) ||
                    index < 0)
                    return null;
                return {
                    lifetime,
                    source: { ...source, galleryId: gallery.id },
                    listId: source.scopeId,
                    kind: "gallery",
                    intent,
                    targetPosition: index + 1,
                    totalCount: null,
                    images: [],
                    variables: {
                        filter: { page: 1, per_page: 50, sort: "path", direction: "ASC" },
                        image_filter: {
                            galleries: { value: [gallery.id], modifier: "INCLUDES" },
                        },
                    },
                };
            },
            fallback: (event) => event.fallback(),
        });
        const nextInChain = (second, third) => (typeof second === "function" ? second : third);
        function open(lifetime, gallery, index, intent, fallback) {
            const source = lifetime?.source;
            return galleryAdapter.open({
                source,
                lifetime: lifetime?.lifetime,
                gallery,
                index,
                intent,
                fallback,
            });
        }
        function Filtered({ props, next, second, }) {
            const entity = React.useContext(EntitySource);
            const kind = props.view;
            const entityKind = kind?.replace("_galleries", "_images");
            const valid = kind === "galleries" ||
                (["performer_galleries", "studio_galleries", "tag_galleries"].includes(kind ?? "") &&
                    (entity?.kind === kind || entity?.kind === entityKind));
            const scopeId = React.useMemo(() => `glide-gallery-list-${++sequence}`, [kind, entity?.entityId]);
            const lifetime = React.useMemo(() => valid
                ? {
                    source: {
                        scopeId,
                        kind: kind,
                        ...(kind === "galleries" ? {} : { entityId: entity?.entityId }),
                    },
                    lifetime: entries.register(scopeId),
                }
                : null, [scopeId, valid]);
            React.useEffect(() => {
                lifetime?.lifetime.activate();
                return () => lifetime?.lifetime.close();
            }, [scopeId, lifetime]);
            return (React.createElement(Scope.Provider, { value: lifetime }, next(props, second)));
        }
        function Card({ props, next, second, }) {
            const lifetime = React.useContext(Scope);
            const content = next(props, second);
            if (!lifetime || props.selecting)
                return content;
            return mapChildren(content, (element) => {
                if (element.props.gallery !== props.gallery)
                    return element;
                const preview = element.props.onPreview;
                const scrubber = element.props.onScrubberClick;
                return React.cloneElement(element, {
                    ...(typeof preview === "function"
                        ? {
                            onPreview: (event) => {
                                if (open(lifetime, props.gallery, 0, "gallery-button", () => preview(event)) !== "invalid") {
                                    event.preventDefault();
                                    event.stopPropagation();
                                }
                            },
                        }
                        : {}),
                    ...(typeof scrubber === "function"
                        ? {
                            onScrubberClick: (index) => {
                                open(lifetime, props.gallery, index, "gallery-scrubber", () => scrubber(index));
                            },
                        }
                        : {}),
                });
            });
        }
        function Wall({ element }) {
            const lifetime = React.useContext(Scope);
            // The selected Stash version returns an ordinary function component here.
            const render = element.type;
            const content = render(element.props);
            if (!lifetime || !React.isValidElement(content))
                return content;
            const gallery = element.props.gallery;
            const click = content.props.onClick;
            const keypress = content.props.onKeyPress;
            if (content.type !== "section" ||
                typeof click !== "function" ||
                typeof keypress !== "function")
                return content;
            const children = mapChildren(content.props.children, (child) => {
                if (child.props.imageCount !== gallery.image_count ||
                    typeof child.props.onClick !== "function" ||
                    !("previewPath" in child.props))
                    return child;
                const native = child.props.onClick;
                return React.cloneElement(child, {
                    onClick: (index) => {
                        open(lifetime, gallery, index, "gallery-scrubber", () => native(index));
                    },
                });
            });
            return React.cloneElement(content, {
                children,
                onClick: (event) => {
                    if (element.props.selecting || gallery.image_count === 0) {
                        click(event);
                        return;
                    }
                    if (open(lifetime, gallery, 0, "gallery-cover", () => click(event)) ===
                        "invalid")
                        return;
                    event.preventDefault();
                    event.stopPropagation();
                },
                onKeyPress: (event) => {
                    if (gallery.image_count === 0) {
                        keypress(event);
                        return;
                    }
                    if (open(lifetime, gallery, 0, "gallery-cover", () => keypress(event)) ===
                        "invalid")
                        return;
                    event.preventDefault();
                    event.stopPropagation();
                },
            });
        }
        function List({ props, next, second, }) {
            const source = React.useContext(Scope)?.source;
            const counts = React.useRef(new Map());
            const revision = React.useRef(0);
            React.useEffect(() => {
                const active = entries.getCurrentEntry();
                const gallery = props.galleries.find((item) => item.id === active?.source?.galleryId);
                if (source &&
                    active?.listId === source.scopeId &&
                    gallery &&
                    counts.current.has(gallery.id) &&
                    counts.current.get(gallery.id) !== gallery.image_count)
                    entries.refresh({
                        source: active.source,
                        listId: active.listId,
                        kind: active.kind,
                        variables: active.variables,
                        totalCount: active.totalCount,
                        images: active.images,
                        imageOffset: active.imageOffset,
                        targetPosition: active.targetPosition,
                        intent: active.intent,
                    }, `gallery-count:${++revision.current}`);
                const previous = active?.source?.galleryId;
                const retainedCount = previous && counts.current.get(previous);
                counts.current = new Map(props.galleries.map((gallery) => [gallery.id, gallery.image_count]));
                // Retain only the active gallery when filtering temporarily removes its card.
                if (previous &&
                    typeof retainedCount === "number" &&
                    !counts.current.has(previous))
                    counts.current.set(previous, retainedCount);
            });
            const content = next(props, second);
            if (!source)
                return content;
            return mapChildren(content, (element) => {
                if (typeof element.type !== "function" ||
                    !props.galleries.includes(element.props.gallery) ||
                    !("selecting" in element.props) ||
                    "onPreview" in element.props)
                    return element;
                return (React.createElement(Wall, { key: element.key, element: element }));
            });
        }
        api.patch.instead("FilteredGalleryList", (props, second, third) => (React.createElement(Filtered, { props: props, next: nextInChain(second, third), second: typeof second === "function" ? undefined : second })));
        api.patch.instead("GalleryList", (props, second, third) => (React.createElement(List, { props: props, next: nextInChain(second, third), second: typeof second === "function" ? undefined : second })));
        api.patch.instead("GalleryCard.Image", (props, second, third) => (React.createElement(Card, { props: props, next: nextInChain(second, third), second: typeof second === "function" ? undefined : second })));
    }

    // A list extension can clone the host filter to point at the first loaded
    // page. Compare the two raw filters before applying the entity constraints.
    function renderedQuery(descriptor, rendered, variables) {
        if (descriptor.images !== rendered.images ||
            descriptor.totalCount !== rendered.totalCount)
            return null;
        if (descriptor.filter === rendered.filter)
            return variables;
        const { per_page: size, page } = variables.filter;
        if (rendered.images.length <= size)
            return null;
        try {
            const first = rendered.filter.currentPage;
            if (!Number.isSafeInteger(first) ||
                first < 1 ||
                first > page ||
                (page - first) * size >= rendered.images.length)
                return null;
            const key = (filter) => JSON.stringify({
                ...filter.makeFindFilter(),
                page: first,
                criteria: filter.makeFilter(),
            });
            if (rendered.filter.itemsPerPage !== size ||
                rendered.filter.makeFindFilter().page !== first ||
                key(descriptor.filter) !== key(rendered.filter))
                return null;
            return { ...variables, filter: { ...variables.filter, page: first } };
        }
        catch {
            return null;
        }
    }
    function imageListSeed(entry, imageId, index) {
        const { page, per_page: size } = entry.variables.filter;
        if (!Number.isSafeInteger(size) ||
            size < 1 ||
            !imageId ||
            index < 0 ||
            entry.images[index]?.id !== imageId ||
            entry.images.some((image, i) => i !== index && image.id === imageId))
            return null;
        const merged = entry.images.length > size;
        if (!merged && entry.images.length <= maxSeedImages)
            return entry;
        const pageStart = Math.floor(index / size) * size;
        const start = Math.max(pageStart, Math.min(index - Math.floor(maxSeedImages / 2), pageStart + size - maxSeedImages));
        return {
            ...entry,
            variables: {
                ...entry.variables,
                filter: { ...entry.variables.filter, page: page + pageStart / size },
            },
            images: entry.images.slice(start, Math.min(start + maxSeedImages, pageStart + size)),
            imageOffset: start - pageStart,
            verifyPosition: merged,
        };
    }
    function fingerprint(images, start = 0, length = images.length) {
        let hash = 2166136261;
        for (let index = start; index < start + length; index++) {
            for (const character of `${images[index]?.id}\0`)
                hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
        }
        return { firstId: images[start]?.id, length, hash: hash >>> 0 };
    }
    // Match the previous run inside an expanded list, even after a prepend
    // with de-duplication. Keep only bounded fingerprints, never the old arrays.
    function createListObserver() {
        const pages = new Map();
        let previous;
        let revision = 0;
        return (entry) => {
            const query = browsingIdentity(entry);
            const { page, per_page: size } = entry.variables.filter;
            const key = `${page}/${size}`;
            const items = fingerprint(entry.images);
            const different = previous &&
                (previous.query !== query || previous.count !== entry.totalCount);
            if (different)
                pages.clear();
            const expanded = previous && items.length > size && items.length > previous.items.length;
            const old = expanded ? previous?.items : pages.get(key);
            let changed = !!different;
            if (old && !changed) {
                const start = expanded && previous?.page !== key
                    ? entry.images.findIndex((image) => image.id === old.firstId)
                    : 0;
                changed =
                    start < 0 ||
                        start + old.length > items.length ||
                        (!expanded && items.length !== old.length) ||
                        old.hash !==
                            (old.length === items.length
                                ? items
                                : fingerprint(entry.images, start, old.length)).hash;
            }
            pages.delete(key);
            pages.set(key, items);
            if (pages.size > 20)
                pages.delete(pages.keys().next().value ?? "");
            previous = { query, count: entry.totalCount, page: key, items };
            return changed ? `host:${++revision}` : null;
        };
    }

    const ratingMutation = client.gql `
  mutation GlideViewerRateImage($input: ImageUpdateInput!) {
    imageUpdate(input: $input) { __typename id rating100 }
  }
`;
    const ratingQuery = client.gql `
  query GlideViewerRating($id: ID!) {
    findImage(id: $id) { __typename id rating100 }
  }
`;
    const ratingFragment = client.gql `
  fragment GlideViewerRatingFields on Image { id rating100 }
`;
    const incrementMutation = client.gql `mutation GlideViewerIncrementO($id: ID!) { imageIncrementO(id: $id) }`;
    const decrementMutation = client.gql `mutation GlideViewerDecrementO($id: ID!) { imageDecrementO(id: $id) }`;
    const resetMutation = client.gql `mutation GlideViewerResetO($id: ID!) { imageResetO(id: $id) }`;
    const countQuery = client.gql `query GlideViewerOCount($id: ID!) { findImage(id: $id) { id o_counter } }`;
    const countFragment = client.gql `fragment GlideViewerOCountFields on Image { id o_counter }`;
    const metadataFragment = client.gql `fragment GlideViewerMetadataFields on Image { id rating100 o_counter }`;
    function createHostMetadataBoundary(api, failure) {
        const client$1 = api.utils?.StashService.getClient();
        const mutate = client$1?.mutate?.bind(client$1);
        const cache = client$1?.cache;
        const refetchQueries = client$1?.refetchQueries?.bind(client$1);
        if (!client$1 || !mutate || !cache || !refetchQueries)
            return undefined;
        const release = "release" in cache && typeof cache.release === "function"
            ? cache.release.bind(cache)
            : undefined;
        if (!release)
            return undefined;
        function synchronize(fields) {
            const id = cache?.identify({ __typename: "Image", id: fields.id });
            if (!cache || !id)
                return;
            const hasRating = fields.rating100 !== undefined;
            const hasCount = fields.o_counter !== undefined;
            if (!hasRating && !hasCount)
                return;
            const fragment = hasRating && hasCount
                ? metadataFragment
                : hasRating
                    ? ratingFragment
                    : countFragment;
            const previous = cache.readFragment({ id, fragment });
            if (previous &&
                (!hasRating || previous.rating100 === fields.rating100) &&
                (!hasCount || previous.o_counter === fields.o_counter))
                return;
            cache.writeFragment({
                id,
                fragment,
                data: { __typename: "Image", ...fields },
            });
            release?.(id);
        }
        const refreshQueries = refetchQueries;
        function refresh(count) {
            const roots = count
                ? [
                    "findImages",
                    "findPerformers",
                    "findPerformer",
                    "findStudios",
                    "findStudio",
                    "stats",
                ]
                : ["findImages"];
            void refreshQueries({
                include: "active",
                updateCache(cache) {
                    for (const fieldName of roots)
                        cache.evict({ id: "ROOT_QUERY", fieldName });
                    if (count) {
                        for (const [id, entity] of Object.entries(cache.extract())) {
                            if (entity?.__typename === "Performer" ||
                                entity?.__typename === "Studio")
                                cache.evict({ id, fieldName: "o_counter" });
                        }
                    }
                },
                onQueryUpdated(query) {
                    const affected = query.query.definitions.some((definition) => definition.kind === "OperationDefinition" &&
                        definition.selectionSet.selections.some((selection) => selection.kind === "Field" &&
                            roots.includes(selection.name.value)));
                    if (!affected || query.options.fetchPolicy === "cache-only")
                        return false;
                    return query.reobserve({
                        fetchPolicy: "network-only",
                        context: { ...query.options.context, queryDeduplication: false },
                    }, client.NetworkStatus.refetch);
                },
            }).catch(() => {
                // Host queries retain their own errors; the metadata was already saved.
            });
        }
        return {
            async rate(id, rating100, signal) {
                const result = await mutate({
                    mutation: ratingMutation,
                    variables: { input: { id, rating100 } },
                    fetchPolicy: "no-cache",
                    errorPolicy: "none",
                    context: { fetchOptions: { signal } },
                });
                if (signal.aborted || !result.data?.imageUpdate)
                    throw new Error("The rating could not be saved.");
                return result.data.imageUpdate;
            },
            async rating(id, signal) {
                const result = await client$1.query({
                    query: ratingQuery,
                    variables: { id },
                    fetchPolicy: "no-cache",
                    errorPolicy: "none",
                    context: { fetchOptions: { signal }, queryDeduplication: false },
                });
                if (signal.aborted || !result.data?.findImage)
                    throw new Error("The saved rating could not be read.");
                return result.data.findImage;
            },
            synchronize(fields, invalidate) {
                synchronize(fields);
                if (invalidate)
                    refresh(false);
            },
            synchronizeMany(images) {
                // A page becomes visible to host watchers only after all accepted fields
                // have been synchronized. Mutation invalidation remains immediate.
                cache.batch({
                    update() {
                        for (const fields of images)
                            synchronize(fields);
                    },
                });
            },
            oCount: {
                async write(id, operation, signal) {
                    const mutations = {
                        increment: incrementMutation,
                        decrement: decrementMutation,
                        reset: resetMutation,
                    };
                    const names = {
                        increment: "imageIncrementO",
                        decrement: "imageDecrementO",
                        reset: "imageResetO",
                    };
                    const result = await mutate({
                        mutation: mutations[operation],
                        variables: { id },
                        fetchPolicy: "no-cache",
                        errorPolicy: "none",
                        context: { fetchOptions: { signal } },
                    });
                    const value = result.data?.[names[operation]];
                    if (signal.aborted ||
                        typeof value !== "number" ||
                        !Number.isInteger(value) ||
                        value < 0)
                        throw new Error("The O Count could not be saved.");
                    return { id, o_counter: value };
                },
                async read(id, signal) {
                    const result = await client$1.query({
                        query: countQuery,
                        variables: { id },
                        fetchPolicy: "no-cache",
                        errorPolicy: "none",
                        context: { fetchOptions: { signal }, queryDeduplication: false },
                    });
                    if (signal.aborted || !result.data?.findImage)
                        throw new Error("The saved O Count could not be read.");
                    return result.data.findImage;
                },
                synchronize(fields, invalidate) {
                    synchronize(fields);
                    if (invalidate)
                        refresh(true);
                },
            },
            failure,
        };
    }

    const installation = Symbol.for("glide-image-viewer.installation");
    const placeholderUrl = `data:image/svg+xml,${encodeURIComponent(placeholderSvg$1)}`;
    function sourceKey(filter) {
        try {
            return JSON.stringify({
                page: filter.currentPage,
                perPage: filter.itemsPerPage,
                q: filter.searchTerm,
                sort: filter.sortBy,
                direction: filter.sortDirection,
                seed: filter.randomSeed,
                criteria: filter.makeFilter(),
            });
        }
        catch {
            return null;
        }
    }
    function queryVariables(filter) {
        try {
            return JSON.parse(JSON.stringify({
                filter: filter.makeFindFilter(),
                image_filter: filter.makeFilter(),
            }));
        }
        catch {
            return null;
        }
    }
    function nextInChain(second, third) {
        const next = typeof second === "function" ? second : third;
        if (typeof next !== "function")
            throw new Error("The Stash patch chain is unavailable.");
        return next;
    }
    function entryKind(view) {
        if (view === "images")
            return "images";
        if (view === "gallery_images")
            return "gallery";
        if (view === "performer_images")
            return "performer";
        if (view === "studio_images")
            return "studio";
        if (view === "tag_images")
            return "tag";
        if (view === "gallery_add_images")
            return "gallery_add";
        return null;
    }
    function installImageViewer(api, browser) {
        const installed = api;
        if (installed[installation])
            return installed[installation];
        const React = api.React;
        let notifyFailure = () => { };
        const controller = createViewerController({
            ...browser,
            metadata: browser.metadata ??
                createHostMetadataBoundary(api, (image, recovered, field) => notifyFailure(image, recovered, field)),
        });
        const entries = createEntryCoordinator({
            getCurrentEntry: () => controller.getSession()?.getSnapshot().entry ?? null,
            open: (entry, imageId) => controller.open(entry, imageId),
            refresh: (entry, changeKey) => controller.refresh(entry, changeKey),
            closeEntry: (listId) => controller.closeEntry(listId),
        });
        function openImage(entry, index, intent, lifetime, notifications, fallback) {
            if (lifetime && !lifetime.active)
                return "ignored";
            const id = entry?.images[index]?.id;
            const seed = entry && id ? imageListSeed(entry, id, index) : null;
            const sort = entry?.variables.filter.sort;
            const openNative = () => {
                const messages = messagesFor(notifications.locale).viewer;
                const content = sort === "random" || sort === "random_-1"
                    ? messages.fallbackRandom
                    : !entry
                        ? messages.fallbackList
                        : !seed || (seed.verifyPosition && !browser.data)
                            ? messages.fallbackPosition
                            : messages.fallback;
                try {
                    notifications.toast.toast({
                        content,
                        variant: "warning",
                        delay: 5000,
                        priority: 10,
                    });
                }
                catch (error) {
                    console.warn("The Stash preview notice could not be shown.", error);
                }
                fallback();
            };
            if (!seed ||
                typeof api.ReactDOM?.createPortal !== "function" ||
                (seed.verifyPosition && !browser.data)) {
                openNative();
                return "invalid";
            }
            return entries.open({ ...seedFromEntry(seed, id, lifetime), intent }, openNative);
        }
        installed[installation] = controller;
        const InformationPanel = createInformationPanel(api);
        const ImageControls = createImageControls(api);
        const Filmstrip = createFilmstripUI(React);
        const BrowserActionDialog = createBrowserActionDialog(api);
        const Scope = React.createContext(null);
        const Entry = React.createContext(null);
        const CommonOwner = React.createContext(false);
        const EntitySource = React.createContext(null);
        let nextListId = 0;
        class ViewerBoundary extends React.Component {
            state = { failed: false };
            static getDerivedStateFromError() {
                return { failed: true };
            }
            componentDidCatch() {
                this.props.session.close("error");
            }
            render() {
                return this.state.failed ? null : this.props.children;
            }
        }
        function findList(node) {
            const matches = [];
            function visit(child) {
                React.Children.forEach(child, (item) => {
                    if (!React.isValidElement(item))
                        return;
                    if (item.type === api.components?.ImageList)
                        matches.push(item.props);
                    else
                        visit(item.props.children);
                });
            }
            visit(node);
            return matches.length === 1 ? (matches[0] ?? null) : null;
        }
        function FilteredEntry({ props, next, second, }) {
            const entity = React.useContext(EntitySource);
            const listId = React.useMemo(() => `glide-list-${++nextListId}`, [props.view, entity?.kind, entity?.entityId]);
            const source = entity?.kind === "gallery_add_images" &&
                (!props.view || props.view === "images")
                ? { ...entity, scopeId: listId }
                : props.view === "images"
                    ? { scopeId: listId, kind: "images" }
                    : entity && entity.kind === props.view
                        ? { ...entity, scopeId: listId }
                        : null;
            const commonOwner = React.useContext(CommonOwner);
            const observe = React.useMemo(createListObserver, [listId]);
            const lifetime = React.useMemo(() => entries.register(listId), [listId]);
            React.useEffect(() => {
                lifetime.activate();
                return lifetime.close;
            }, [listId, lifetime]);
            const captured = React.useRef(null);
            const pendingQuery = React.useRef(null);
            const models = React.useRef(new WeakMap());
            const filterHook = React.useMemo(() => {
                const original = props.filterHook;
                if (!original)
                    return undefined;
                return (filter) => {
                    const source = sourceKey(filter);
                    const model = original(filter);
                    captured.current = {
                        ordinal: (captured.current?.ordinal ?? 0) + 1,
                        model,
                        source,
                        hook: original,
                    };
                    return model;
                };
            }, [props.filterHook]);
            const previousOrdinal = captured.current?.ordinal;
            // Observe the host's actual hook invocation; do not recompute effective filters.
            const content = next({ ...props, filterHook }, second);
            const descriptor = findList(content);
            const changed = captured.current && previousOrdinal !== captured.current.ordinal;
            if (changed && captured.current) {
                const variables = queryVariables(captured.current.model);
                const previous = pendingQuery.current;
                const sameSource = previous?.source === captured.current.source &&
                    previous?.hook === captured.current.hook;
                pendingQuery.current = {
                    source: captured.current.source,
                    hook: captured.current.hook,
                    variables,
                    ambiguous: !!sameSource &&
                        (previous.ambiguous ||
                            JSON.stringify(previous.variables) !== JSON.stringify(variables)),
                };
            }
            let variables = null;
            if (descriptor) {
                const known = models.current.get(descriptor.filter);
                const candidate = pendingQuery.current;
                const matchesCandidate = candidate?.source != null &&
                    candidate.source === sourceKey(descriptor.filter) &&
                    candidate.hook === props.filterHook;
                // Sidebar initialization can temporarily hide a list after its query ran.
                // A single matching candidate bridges that gap; ambiguity always falls back.
                variables = !props.filterHook
                    ? queryVariables(descriptor.filter)
                    : changed && matchesCandidate
                        ? candidate.variables
                        : (known?.get(props.filterHook) ??
                            (matchesCandidate && !candidate.ambiguous
                                ? candidate.variables
                                : null));
                if (variables && props.filterHook) {
                    const byHook = known ?? new WeakMap();
                    byHook.set(props.filterHook, variables);
                    models.current.set(descriptor.filter, byHook);
                    pendingQuery.current = null;
                }
            }
            if (source && source.kind !== "images") {
                const field = source.kind === "gallery_images" || source.kind === "gallery_add_images"
                    ? "galleries"
                    : source.kind === "studio_images"
                        ? "studios"
                        : source.kind === "tag_images"
                            ? "tags"
                            : "performers";
                const constraint = variables?.image_filter[field];
                const scoped = constraint &&
                    typeof constraint === "object" &&
                    !Array.isArray(constraint)
                    ? constraint
                    : null;
                if (scoped?.modifier !==
                    (source.kind === "studio_images"
                        ? "INCLUDES"
                        : source.kind === "gallery_add_images"
                            ? "EXCLUDES"
                            : "INCLUDES_ALL") ||
                    !Array.isArray(scoped.value) ||
                    !scoped.value.includes(source.entityId))
                    variables = null;
            }
            return (React.createElement(Scope.Provider, { value: {
                    listId,
                    lifetime,
                    kind: entryKind(source?.kind ?? props.view),
                    source,
                    descriptor,
                    variables,
                    observe,
                } },
                content,
                commonOwner ? null : React.createElement(ViewerOwner, { listId: listId })));
        }
        function useNotifications() {
            const { locale } = api.libraries.Intl.useIntl();
            const toast = api.hooks.useToast();
            const showToast = toast.toast;
            notifyFailure = (image, recovered, field) => {
                const { viewer } = messagesFor(locale);
                showToast({
                    content: (field === "o_counter"
                        ? recovered
                            ? viewer.oCount.saveFailed
                            : viewer.oCount.recoveryFailed
                        : recovered
                            ? viewer.rating.saveFailed
                            : viewer.rating.recoveryFailed).replace("{image}", `${image.title || image.id} (#${image.id})`),
                    variant: "danger",
                    priority: 100,
                    delay: 5000,
                });
            };
            return { locale, toast };
        }
        function ViewerOwner({ listId }) {
            useNotifications();
            const session = React.useSyncExternalStore(controller.subscribe, controller.getSession);
            if (!session || (listId && session.getSnapshot().entry.listId !== listId))
                return null;
            return (React.createElement(ViewerBoundary, { session: session },
                React.createElement(Viewer, { session: session })));
        }
        function Viewer({ session }) {
            const getPresentation = React.useMemo(() => createPresentationSnapshot(session), [session]);
            const snapshot = React.useSyncExternalStore(session.subscribe, getPresentation);
            const { locale } = api.libraries.Intl.useIntl();
            const { common, viewer: messages } = messagesFor(locale);
            const viewer = React.useRef(null);
            const canvas = React.useRef(null);
            const videoHost = React.useRef(null);
            React.useLayoutEffect(() => {
                if (videoHost.current)
                    return session.attachVideoDisplay(videoHost.current);
            }, [session]);
            React.useLayoutEffect(() => {
                if (viewer.current)
                    return session.attachCloseDisplay(createBrowserCloseDisplay(viewer.current, () => browser.motion?.reducedMotion() ?? false));
            }, [session]);
            React.useLayoutEffect(() => {
                if (viewer.current)
                    return session.attachFullscreenTarget(createBrowserFullscreenTarget(viewer.current));
            }, [session]);
            const imageDisplay = React.useRef(null);
            const imagePreview = React.useRef(null);
            const swipeDisplay = React.useMemo(createBrowserMainSwipeDisplay, [
                session,
            ]);
            React.useLayoutEffect(() => session.attachMainSwipeDisplay(swipeDisplay.display), [session, swipeDisplay]);
            React.useLayoutEffect(() => {
                swipeDisplay.configure(snapshot.canvas?.width ?? 0, snapshot.mainSwipe.coordinate);
            }, [swipeDisplay, snapshot.canvas?.width, snapshot.mainSwipe.coordinate]);
            const empty = snapshot.dataStatus === "empty";
            const currentMainImage = snapshot.mainSwipe.items.find((item) => item.coordinate === snapshot.mainSwipe.coordinate);
            React.useLayoutEffect(() => {
                if (!canvas.current)
                    return;
                return bindCanvasInput(canvas.current, session);
            }, [session]);
            React.useLayoutEffect(() => {
                if (empty || !imageDisplay.current)
                    return;
                return session.attachImageDisplay(createBrowserImageDisplayTarget(imageDisplay.current, imagePreview.current));
            }, [
                session,
                empty,
                snapshot.mainSwipe.coordinate,
                currentMainImage?.imageId,
                currentMainImage?.fallbackUrl,
            ]);
            React.useLayoutEffect(() => {
                const node = canvas.current;
                if (!node)
                    return;
                const measure = () => {
                    const rect = node.getBoundingClientRect();
                    session.dispatch({
                        type: "measure-canvas",
                        source: "layout",
                        width: rect.width,
                        height: rect.height,
                    });
                };
                measure();
                const observer = typeof ResizeObserver === "function"
                    ? new ResizeObserver(measure)
                    : undefined;
                observer?.observe(node);
                window.addEventListener("resize", measure);
                document.addEventListener("fullscreenchange", measure);
                return () => {
                    observer?.disconnect();
                    window.removeEventListener("resize", measure);
                    document.removeEventListener("fullscreenchange", measure);
                };
            }, [session, snapshot.informationOpen]);
            const [jumpOpen, setJumpOpen] = React.useState(false);
            const [jumpValue, setJumpValue] = React.useState("");
            const jumpPanel = React.useRef(null);
            const jumpInput = React.useRef(null);
            React.useEffect(() => {
                if (!jumpOpen)
                    return;
                jumpInput.current?.focus();
                jumpInput.current?.select();
                const dismiss = (event) => {
                    if (event.target instanceof Node &&
                        !jumpPanel.current?.contains(event.target))
                        setJumpOpen(false);
                };
                document.addEventListener("pointerdown", dismiss);
                return () => document.removeEventListener("pointerdown", dismiss);
            }, [jumpOpen]);
            const indicator = imageViewFeedback(snapshot.view, messages) ??
                (snapshot.notice === "invalid-position"
                    ? messages.navigation.invalidPosition.replace("{total}", String(snapshot.totalCount))
                    : snapshot.notice === "list-changed"
                        ? messages.navigation.listChanged
                        : snapshot.notice === "wrap-start"
                            ? messages.navigation.wrapStart
                            : snapshot.notice === "wrap-end"
                                ? messages.navigation.wrapEnd
                                : null);
            const indicatorText = React.useRef("");
            if (indicator)
                indicatorText.current = indicator;
            const mediaIssues = ["thumbnail", "original"].filter((target) => snapshot.media[target].status === "failed" ||
                snapshot.media[target].retrying);
            const retries = mediaIssues.length === 2 ? ["failed"] : mediaIssues;
            const failedCollection = snapshot.refreshFailed ||
                snapshot.initialLoadFailed ||
                (!snapshot.totalCountKnown && snapshot.dataStatus === "failed");
            const navigationBlocked = failedCollection || positionBlocked(snapshot);
            const showMedia = snapshot.dataStatus !== "empty" &&
                snapshot.dataStatus !== "unavailable" &&
                snapshot.media.kind !== "no-file" &&
                !failedCollection;
            if (snapshot.status === "closed")
                return null;
            return api.ReactDOM.createPortal(React.createElement("div", { className: `glide-image-viewer${snapshot.informationOpen ? " glide-information-open" : ""}${snapshot.extensionOpen ? " glide-extension-open" : ""}${snapshot.controlsVisible ? "" : " glide-controls-hidden"}`, ref: viewer, role: "dialog", "aria-modal": "true", "aria-label": messages.title, onKeyDown: (event) => event.stopPropagation(), onKeyUp: (event) => event.stopPropagation(), onKeyPress: (event) => event.stopPropagation() },
                React.createElement("div", { className: "glide-viewer-backdrop", "aria-hidden": "true" }),
                snapshot.browserActions.error ? (React.createElement(BrowserActionDialog, { session: session, error: snapshot.browserActions.error, locale: locale })) : null,
                failedCollection ? null : (React.createElement(InformationPanel, { session: session, snapshot: snapshot, locale: locale })),
                React.createElement("div", { className: "glide-viewer-main-area" },
                    React.createElement("div", { className: "glide-main-canvas", ref: canvas },
                        snapshot.dataStatus === "empty" ? (React.createElement("p", { className: "glide-empty-message" }, messages.navigation.empty)) : (snapshot.mainSwipe.items.map((item) => (React.createElement("div", { className: "glide-main-page", key: item.coordinate, ref: (node) => swipeDisplay.register(item.coordinate, node), "aria-hidden": item.coordinate !== snapshot.mainSwipe.coordinate },
                            item.fallbackUrl !== undefined ? (React.createElement("img", { key: `preview-${item.imageId}`, ref: item.coordinate === snapshot.mainSwipe.coordinate
                                    ? imagePreview
                                    : (node) => {
                                        if (node)
                                            createBrowserImageDisplayTarget(node).render(item.pose);
                                    }, className: "glide-main-preview", src: item.fallbackUrl ?? placeholderUrl, alt: "", "aria-hidden": "true", draggable: false })) : null,
                            React.createElement("img", { key: `image-${item.imageId}`, decoding: "async", ref: item.coordinate === snapshot.mainSwipe.coordinate
                                    ? imageDisplay
                                    : (node) => {
                                        if (node)
                                            createBrowserImageDisplayTarget(node).render(item.pose);
                                    }, className: `glide-main-media${item.url ? "" : " glide-placeholder"}`, src: item.url ?? placeholderUrl, alt: item.title || messages.loading.unavailable, draggable: false }))))),
                        React.createElement("div", { className: "glide-video-host", ref: videoHost, "aria-busy": snapshot.media.video.status === "loading", style: {
                                bottom: snapshot.filmstrip.visible
                                    ? `calc(${snapshot.filmstrip.height + snapshot.filmstrip.lift + snapshot.filmstrip.bottom + 12}px + env(safe-area-inset-bottom, 0px))`
                                    : undefined,
                            } }),
                        React.createElement("div", { className: "glide-video-overlay", ref: swipeDisplay.overlay, style: {
                                visibility: snapshot.mainSwipe.committed ? "hidden" : undefined,
                            } }, showMedia &&
                            snapshot.media.kind === "video" &&
                            snapshot.image?.paths.image &&
                            snapshot.media.video.status === "idle" ? (React.createElement("button", { className: "glide-video-play glide-nav-icon", type: "button", "aria-label": messages.video.play, title: messages.video.play, disabled: snapshot.status !== "open", onClick: () => session.dispatch({ type: "play-video", source: "button" }) },
                            React.createElement(IconPlayerPlay, { size: 25, stroke: 1.8, "aria-hidden": "true" }))) : null),
                        React.createElement("div", { className: "glide-media-feedback", ref: swipeDisplay.feedback, style: {
                                visibility: snapshot.mainSwipe.committed ? "hidden" : undefined,
                            }, "data-image-id": snapshot.image?.id, "aria-live": "polite" },
                            positionBlocked(snapshot) ? (React.createElement("button", { type: "button", className: "glide-media-message glide-retry-message glide-position-retry", disabled: snapshot.status !== "open" ||
                                    snapshot.positionCheck === "retrying", onClick: () => session.dispatch({
                                    type: "retry-position",
                                    source: "button",
                                }) }, snapshot.positionCheck === "retrying"
                                ? common.retrying
                                : messages.loading.positionFailed)) : null,
                            snapshot.dataStatus === "failed" || snapshot.dataRetrying ? (React.createElement("button", { className: "glide-media-message glide-retry-message", type: "button", disabled: snapshot.dataRetrying || snapshot.status !== "open", onClick: () => session.dispatch({ type: "retry-data", source: "button" }) }, snapshot.dataRetrying
                                ? common.retrying
                                : messages.loading.dataFailed)) : null,
                            snapshot.dataStatus === "empty" ? null : snapshot.dataStatus ===
                                "unavailable" ? (React.createElement("output", { className: "glide-media-message" }, messages.loading.unavailable)) : snapshot.media.kind === "no-file" ? (React.createElement("output", { className: "glide-media-message" }, messages.loading.noFile)) : null,
                            showMedia
                                ? retries.map((target) => {
                                    const retrying = target === "failed"
                                        ? mediaIssues.some((part) => snapshot.media[part].retrying)
                                        : snapshot.media[target].retrying;
                                    return (React.createElement("button", { key: target, className: "glide-media-message glide-retry-message", type: "button", disabled: retrying || snapshot.status !== "open", onClick: () => session.dispatch({
                                            type: "retry-media",
                                            target,
                                            source: "button",
                                        }) }, retrying
                                        ? common.retrying
                                        : target === "failed"
                                            ? messages.loading.mediaFailed
                                            : target === "thumbnail"
                                                ? messages.loading.thumbnailFailed
                                                : messages.loading.originalFailed));
                                })
                                : null,
                            (snapshot.refreshing && !snapshot.refreshFailed) ||
                                (showMedia &&
                                    !retries.length &&
                                    !snapshot.dataRetrying &&
                                    snapshot.media.status !== "ready") ? (React.createElement("output", { className: "glide-media-message" }, snapshot.dataStatus === "loading"
                                ? messages.loading.data
                                : snapshot.media.status === "loading"
                                    ? messages.loading.image
                                    : snapshot.media.kind === "video"
                                        ? messages.video.title
                                        : messages.loading.unavailable)) : null,
                            showMedia &&
                                snapshot.media.kind === "video" &&
                                snapshot.media.video.status === "failed" ? (React.createElement("button", { className: "glide-media-message glide-retry-message", type: "button", disabled: snapshot.status !== "open", onClick: () => session.dispatch({ type: "play-video", source: "button" }) }, messages.video.loadFailed)) : null,
                            snapshot.media.video.retrying ? (React.createElement("button", { className: "glide-media-message glide-retry-message", type: "button", disabled: true }, common.retrying)) : null,
                            showMedia &&
                                snapshot.media.kind === "video" &&
                                snapshot.media.video.status === "unsupported" ? (React.createElement("output", { className: "glide-media-message" }, messages.video.unsupported)) : null)),
                    snapshot.totalCount > 1 ? (React.createElement(React.Fragment, null,
                        React.createElement("button", { className: "glide-nav-zone glide-nav-left", type: "button", "aria-label": messages.navigation.previous, disabled: snapshot.status !== "open" ||
                                snapshot.refreshing ||
                                navigationBlocked ||
                                !snapshot.totalCountKnown, title: messages.navigation.previous, onClick: () => session.dispatch({ type: "previous", source: "button" }) },
                            React.createElement("span", { className: "glide-nav-icon" },
                                React.createElement(IconChevronLeft, { size: 28, stroke: 1.8, "aria-hidden": "true" }))),
                        React.createElement("button", { className: "glide-nav-zone glide-nav-right", type: "button", "aria-label": messages.navigation.next, disabled: snapshot.status !== "open" ||
                                snapshot.refreshing ||
                                navigationBlocked ||
                                !snapshot.totalCountKnown, title: messages.navigation.next, onClick: () => session.dispatch({ type: "next", source: "button" }) },
                            React.createElement("span", { className: "glide-nav-icon" },
                                React.createElement(IconChevronRight, { size: 28, stroke: 1.8, "aria-hidden": "true" }))))) : null,
                    React.createElement(Filmstrip, { session: session, locale: locale }),
                    React.createElement("div", { className: "glide-top-toolbar-wrapper" },
                        React.createElement("div", { className: "glide-top-toolbar" },
                            React.createElement("div", { className: "glide-counter-wrapper", ref: jumpPanel },
                                React.createElement("button", { className: `glide-counter${jumpOpen ? " active" : ""}`, type: "button", disabled: snapshot.totalCount === 0 ||
                                        snapshot.status !== "open" ||
                                        snapshot.refreshing ||
                                        navigationBlocked ||
                                        !snapshot.totalCountKnown, "aria-label": messages.navigation.jump, title: messages.navigation.jump, "aria-expanded": jumpOpen, onClick: () => {
                                        setJumpValue(snapshot.positionValid ? String(snapshot.position) : "");
                                        setJumpOpen(!jumpOpen);
                                    } },
                                    React.createElement("span", { className: "glide-counter-current" }, snapshot.positionValid ? snapshot.position : "—"),
                                    React.createElement("span", { className: "glide-counter-divider" }, "/"),
                                    React.createElement("span", { className: "glide-counter-total" }, snapshot.totalCountKnown ? snapshot.totalCount : "—"),
                                    React.createElement(IconChevronDown, { size: 11, stroke: 1.8, "aria-hidden": "true" })),
                                jumpOpen ? (React.createElement("form", { className: "glide-jump-panel", noValidate: true, onSubmit: (event) => {
                                        event.preventDefault();
                                        const result = session.dispatch({
                                            type: "jump",
                                            position: /^\d+$/.test(jumpValue)
                                                ? Number(jumpValue)
                                                : Number.NaN,
                                            source: "position",
                                        });
                                        if (result === "accepted")
                                            setJumpOpen(false);
                                    } },
                                    React.createElement("input", { ref: jumpInput, disabled: snapshot.status !== "open" ||
                                            snapshot.refreshing ||
                                            navigationBlocked ||
                                            !snapshot.totalCountKnown, className: "glide-jump-input", type: "number", inputMode: "numeric", min: 1, max: snapshot.totalCount, step: 1, value: jumpValue, "aria-label": messages.navigation.position, onChange: (event) => setJumpValue(event.target.value), onKeyDown: (event) => {
                                            if (event.key === "Escape") {
                                                event.preventDefault();
                                                setJumpOpen(false);
                                            }
                                        } }),
                                    React.createElement("button", { className: "glide-jump-button", type: "submit", disabled: snapshot.status !== "open" ||
                                            snapshot.refreshing ||
                                            navigationBlocked ||
                                            !snapshot.totalCountKnown, "aria-label": messages.navigation.go, title: messages.navigation.go },
                                        React.createElement(IconArrowRight, { size: 16, stroke: 1.8, "aria-hidden": "true" })))) : null),
                            React.createElement("button", { className: `glide-tool-btn glide-information-toggle${snapshot.informationOpen ? " active" : ""}`, type: "button", "aria-label": messages.information.title, title: messages.information.title, "aria-expanded": snapshot.informationOpen, disabled: snapshot.status !== "open" || failedCollection, onClick: () => session.dispatch({
                                    type: "toggle-information",
                                    source: "button",
                                }) },
                                React.createElement(IconInfoCircle, { size: 20, stroke: 1.8, "aria-hidden": "true" })),
                            failedCollection ? null : (React.createElement(ImageControls, { session: session, snapshot: snapshot, locale: locale })),
                            React.createElement("button", { className: "glide-tool-btn glide-close-btn", type: "button", "aria-label": common.close, title: common.close, disabled: snapshot.status !== "open", onClick: () => session.dispatch({ type: "close", source: "button" }) },
                                React.createElement(IconX, { size: 20, stroke: 1.8, "aria-hidden": "true" })))),
                    React.createElement("output", { className: `glide-action-indicator${indicator ? " active" : ""}`, "aria-live": "polite", "aria-hidden": !indicator },
                        React.createElement("span", null, indicatorText.current)))), document.body);
        }
        function ListEntry({ props, next, second, }) {
            const scope = React.useContext(Scope);
            const commonOwner = React.useContext(CommonOwner);
            const signature = JSON.stringify([
                scope?.kind,
                scope?.variables,
                props.totalCount,
            ]);
            const generation = React.useRef({
                images: props.images,
                filter: props.filter,
                signature,
                value: 1,
            });
            if (generation.current.images !== props.images ||
                generation.current.filter !== props.filter ||
                generation.current.signature !== signature) {
                generation.current = {
                    images: props.images,
                    filter: props.filter,
                    signature,
                    value: generation.current.value + 1,
                };
            }
            const notifications = useNotifications();
            const variables = scope?.descriptor && scope.variables
                ? renderedQuery(scope.descriptor, props, scope.variables)
                : null;
            const entry = scope?.kind && variables
                ? {
                    listId: scope.listId,
                    generation: generation.current.value,
                    kind: scope.kind,
                    source: scope.source ?? undefined,
                    variables,
                    totalCount: props.totalCount,
                    images: props.images,
                }
                : null;
            React.useEffect(() => {
                if (!entry?.source || !scope)
                    return;
                const change = scope.observe(entry);
                if (change)
                    entries.refresh(seedFromEntry({ ...entry, images: [] }), change);
            });
            const content = next(props, second);
            if (scope?.source &&
                React.isValidElement(content) &&
                content.props.images === props.images) {
                const preview = content.props.onPreview;
                const wall = content.props.handleImageOpen;
                let lastWallPosition = null;
                if (typeof preview === "function" || typeof wall === "function") {
                    const open = (index, event) => {
                        if (!preview) {
                            if (lastWallPosition === index)
                                return;
                            lastWallPosition = index;
                            queueMicrotask(() => {
                                if (lastWallPosition === index)
                                    lastWallPosition = null;
                            });
                        }
                        const result = openImage(entry, index, preview ? "image-preview" : "image-wall", scope.lifetime, notifications, () => {
                            if (preview && event)
                                preview(index, event);
                            else
                                wall?.(index);
                        });
                        if (result !== "invalid")
                            event?.preventDefault();
                    };
                    return (React.createElement(Entry.Provider, { value: null }, React.cloneElement(content, preview ? { onPreview: open } : { handleImageOpen: open })));
                }
            }
            return (React.createElement(Entry.Provider, { value: commonOwner && scope?.kind ? null : entry }, content));
        }
        function CardEntry({ props, next, second, }) {
            const entry = React.useContext(Entry);
            const scope = React.useContext(Scope);
            const notifications = useNotifications();
            const commonOwner = React.useContext(CommonOwner);
            if (commonOwner && !entry)
                return next(props, second);
            const preview = props.onPreview;
            const onPreview = preview
                ? (event) => {
                    const index = entry?.images.findIndex((image) => image.id === props.image.id) ??
                        -1;
                    const result = openImage(entry, index, "image-preview", scope?.lifetime, notifications, () => preview(event));
                    if (result !== "invalid")
                        event.preventDefault();
                }
                : undefined;
            return next({ ...props, onPreview }, second);
        }
        api.patch.instead("App", (props, second, third) => (React.createElement(CommonOwner.Provider, { value: true },
            nextInChain(second, third)(props, typeof second === "function" ? undefined : second),
            React.createElement(ViewerOwner, null))));
        for (const [component, field, kind] of [
            ["GalleryImagesPanel", "gallery", "gallery_images"],
            ["PerformerImagesPanel", "performer", "performer_images"],
            ["PerformerGalleriesPanel", "performer", "performer_galleries"],
            ["StudioPage", "studio", "studio_images"],
            ["TagPage", "tag", "tag_images"],
            ["GalleryAddPanel", "gallery", "gallery_add_images"],
        ]) {
            api.patch.instead(component, (props, second, third) => {
                const id = props[field]?.id;
                return (React.createElement(EntitySource.Provider, { value: typeof id === "string" && id.length > 0
                        ? {
                            kind,
                            entityId: id,
                            ...(kind === "gallery_images" ? { galleryId: id } : {}),
                            ...(kind === "gallery_add_images"
                                ? { excludedGalleryId: id }
                                : {}),
                        }
                        : null }, nextInChain(second, third)(props, typeof second === "function" ? undefined : second)));
            });
        }
        api.patch.instead("FilteredImageList", (props, second, third) => (React.createElement(FilteredEntry, { props: props, next: nextInChain(second, third), second: typeof second === "function" ? undefined : second })));
        api.patch.instead("ImageList", (props, second, third) => (React.createElement(ListEntry, { props: props, next: nextInChain(second, third), second: typeof second === "function" ? undefined : second })));
        api.patch.instead("ImageCard", (props, second, third) => (React.createElement(CardEntry, { props: props, next: nextInChain(second, third), second: typeof second === "function" ? undefined : second })));
        installGalleryEntries(api, entries, EntitySource);
        installGalleryDetailEntries(api, entries);
        return controller;
    }

    const api = globalThis.PluginApi;
    if (api?.React && typeof api.patch?.instead === "function") {
        installImageViewer(api, {
            ...createBrowserLease(document, api.Event),
            thumbnail: createBrowserThumbnailBoundary(document),
            data: createHostDataBoundary(api),
            motion: createBrowserImageMotionBoundary(document),
        });
    }

})(PluginApi.libraries.Apollo, PluginApi.React);
