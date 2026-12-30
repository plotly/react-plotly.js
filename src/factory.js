import React, {forwardRef, useCallback, useEffect, useRef} from 'react';

import {eventNames, getPlotlyEventName, getPropName, updateEvents} from './events.js';

// Check if a window is available since SSR (server-side rendering)
// breaks unnecessarily if you try to use it server-side.
const isBrowser = typeof window !== 'undefined';

// Module-level frozen defaults so identity stays stable across renders when a
// consumer omits the prop. Without this, the `===` checks in the update
// effect would always see "changed" and trigger a needless Plotly.react.
const DEFAULT_DATA = Object.freeze([]);
const DEFAULT_STYLE = Object.freeze({position: 'relative', display: 'inline-block'});

export default function plotComponentFactory(Plotly) {
  return forwardRef(function PlotlyComponent(
    {
      data = DEFAULT_DATA,
      layout,
      config,
      frames,
      revision,
      onInitialized,
      onUpdate,
      onPurge,
      onError,
      debug = false,
      style = DEFAULT_STYLE,
      className,
      useResizeHandler = false,
      divId,
      ...eventProps
    },
    forwardedRef
  ) {
    const elRef = useRef(null);
    const promiseRef = useRef(Promise.resolve());
    const handlersRef = useRef({});
    const resizeHandlerRef = useRef(null);
    const unmountingRef = useRef(false);
    const prevRef = useRef(null);

    // Refs that mirror the latest values of callbacks consumed by listeners
    // attached during mount (which must keep stable identity across renders).
    const onUpdateRef = useRef(onUpdate);
    onUpdateRef.current = onUpdate;
    const onPurgeRef = useRef(onPurge);
    onPurgeRef.current = onPurge;
    const eventPropsRef = useRef(eventProps);
    eventPropsRef.current = eventProps;

    // Stable closure for plotly update events. Reads latest `onUpdate` via the
    // ref so the listener identity stays the same across renders — we need the
    // same function reference for both `.on(...)` and `.removeListener(...)`.
    const handleUpdate = useRef(() => {
      const cb = onUpdateRef.current;
      if (typeof cb !== 'function' || !elRef.current) {
        return;
      }
      const el = elRef.current;
      const frames = el._transitionData ? el._transitionData._frames : null;
      cb({data: el.data, layout: el.layout, frames}, el);
    }).current;

    const setRef = useCallback(
      (el) => {
        elRef.current = el;
        if (typeof forwardedRef === 'function') {
          forwardedRef(el);
        } else if (forwardedRef) {
          forwardedRef.current = el;
        }
        if (debug && isBrowser && el) {
          window.gd = el;
        }
      },
      [forwardedRef, debug]
    );

    // Mount + update effect: no deps array, so it runs after every render —
    // mirroring the original componentDidMount + componentDidUpdate flow.
    useEffect(() => {
      unmountingRef.current = false;

      if (prevRef.current === null) {
        prevRef.current = {data, layout, config, frames, revision};
        runPlotlyReact(true, onInitialized);
        return;
      }

      const prev = prevRef.current;
      const numPrev = prev.frames && prev.frames.length ? prev.frames.length : 0;
      const numNext = frames && frames.length ? frames.length : 0;

      const figureChanged = !(
        prev.layout === layout &&
        prev.data === data &&
        prev.config === config &&
        numPrev === numNext
      );
      const revisionWasDefined = prev.revision !== void 0;
      const revisionChanged = prev.revision !== revision;

      prevRef.current = {data, layout, config, frames, revision};

      if (!figureChanged && (!revisionWasDefined || !revisionChanged)) {
        updateEventHandlers();
        return;
      }

      runPlotlyReact(false, onUpdate);
    });

    // Cleanup effect — runs on unmount only.
    useEffect(() => {
      const el = elRef.current;
      return () => {
        unmountingRef.current = true;
        if (el) {
          if (typeof onPurgeRef.current === 'function') {
            const frames = el._transitionData ? el._transitionData._frames : null;
            onPurgeRef.current({data: el.data, layout: el.layout, frames}, el);
          }
          if (el.removeListener) {
            updateEvents.forEach((evt) => el.removeListener(evt, handleUpdate));
          }
          Plotly.purge(el);
        }
        if (resizeHandlerRef.current && isBrowser) {
          window.removeEventListener('resize', resizeHandlerRef.current);
          resizeHandlerRef.current = null;
        }
        // Reset refs so StrictMode's re-setup looks like a fresh mount
        prevRef.current = null;
        promiseRef.current = Promise.resolve();
        handlersRef.current = {};
      };
    }, []);

    function runPlotlyReact(shouldInvokeResize, figureCallback) {
      promiseRef.current = promiseRef.current
        .then(async () => {
          if (unmountingRef.current) {
            return;
          }
          const el = elRef.current;
          if (!el) {
            throw new Error('Missing element reference');
          }
          try {
            await Plotly.react(el, {data, layout, config, frames});
          } catch (err) {
            // A partially rendered plot can still emit events, for example
            // when a map tile fails after Plotly initialized the graph div.
            if (
              !unmountingRef.current &&
              elRef.current === el &&
              typeof el.on === 'function' &&
              typeof el.removeListener === 'function'
            ) {
              syncWindowResize(false);
              syncEventHandlers();
              syncUpdateEvents();
            }
            throw err;
          }
        })
        .then(() => {
          if (unmountingRef.current) {
            return;
          }
          syncWindowResize(shouldInvokeResize);
          syncEventHandlers();
          invokeFigureCallback(figureCallback);
          syncUpdateEvents();
        })
        .catch((err) => {
          if (typeof onError === 'function') {
            onError(err);
          }
        });
    }

    function invokeFigureCallback(callback) {
      if (typeof callback !== 'function' || !elRef.current) {
        return;
      }
      const el = elRef.current;
      const f = el._transitionData ? el._transitionData._frames : null;
      callback({data: el.data, layout: el.layout, frames: f}, el);
    }

    // Plotly.react can drop every listener when it draws the plot from scratch,
    // for example after a failed render. The wrapper cannot detect this, so each
    // sync removes and adds its listeners again. This also prevents duplicates.
    function syncUpdateEvents() {
      const el = elRef.current;
      if (!el || !el.removeListener) {
        return;
      }
      updateEvents.forEach((evt) => {
        el.removeListener(evt, handleUpdate);
        el.on(evt, handleUpdate);
      });
    }

    function syncWindowResize(invoke) {
      if (!isBrowser) {
        return;
      }
      if (useResizeHandler && !resizeHandlerRef.current) {
        resizeHandlerRef.current = () => Plotly.Plots.resize(elRef.current);
        window.addEventListener('resize', resizeHandlerRef.current);
        if (invoke) {
          resizeHandlerRef.current();
        }
      } else if (!useResizeHandler && resizeHandlerRef.current) {
        window.removeEventListener('resize', resizeHandlerRef.current);
        resizeHandlerRef.current = null;
      }
    }

    // The figure is unchanged, so there is no Plotly.react call to sync the event
    // handlers after. Queue the sync so that it never runs during a render.
    function updateEventHandlers() {
      const handlersChanged = eventNames.some(
        (eventName) => handlersRef.current[eventName] !== eventProps[getPropName(eventName)]
      );
      if (!handlersChanged) {
        return;
      }
      promiseRef.current = promiseRef.current.then(() => {
        if (unmountingRef.current || !elRef.current || !elRef.current.removeListener) {
          return;
        }
        syncEventHandlers();
        syncUpdateEvents();
      });
    }

    function syncEventHandlers() {
      eventNames.forEach((eventName) => {
        const prop = eventPropsRef.current[getPropName(eventName)];
        if (handlersRef.current[eventName]) {
          removeEventHandler(eventName);
        }
        if (prop) {
          addEventHandler(eventName, prop);
        }
      });
    }

    function addEventHandler(eventName, prop) {
      handlersRef.current[eventName] = prop;
      elRef.current.on(getPlotlyEventName(eventName), prop);
    }

    function removeEventHandler(eventName) {
      elRef.current.removeListener(getPlotlyEventName(eventName), handlersRef.current[eventName]);
      delete handlersRef.current[eventName];
    }

    return <div id={divId} style={style} ref={setRef} className={className} />;
  });
}
