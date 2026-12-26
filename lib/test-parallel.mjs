// Lässt die Tests einer Datei nebeneinander laufen. node --test verteilt nur
// ganze Dateien auf Prozesse. Eine lange Datei bestimmt so allein die Dauer.
import { AsyncLocalStorage } from 'node:async_hooks'
import { basename } from 'node:path'
import { availableParallelism } from 'node:os'
import { describe, test as nodeTest } from 'node:test'

/** @typedef {() => void | Promise<void>} Rumpf */

/**
 * Ersatz für `test` und `afterEach` in Dateien mit unabhängigen, langsamen Tests.
 *
 * Jeder Test braucht eigene Dateien, Ports und Umgebungsvariablen. Ein Test darf
 * den Zustand des Prozesses nicht ändern, also kein process.umask, process.chdir
 * oder process.env. Die übrigen Tests laufen im selben Prozess.
 *
 * `test` sammelt nur. Ist die Datei ausgewertet, meldet ein Microtask alle Tests
 * in einer Suite an. Ein vergessener Startaufruf kann so keinen Test verschlucken.
 *
 * @param {number} grenze Höchstzahl gleichzeitiger Tests, höchstens die Zahl der Kerne, mindestens 2
 */
export function paralleleTests(grenze) {
  /** @type {AsyncLocalStorage<Rumpf[]>} */
  const eigene = new AsyncLocalStorage()
  /** @type {Array<() => void>} */
  let gesammelt = []

  const anmelden = () => {
    const alle = gesammelt
    gesammelt = []
    describe(
      basename(process.argv[1] ?? 'Tests'),
      { concurrency: Math.min(grenze, Math.max(2, availableParallelism())) },
      () => {
        for (const los of alle) los()
      },
    )
  }

  /**
   * Wie `test` aus node:test.
   * @param {string} name
   * @param {import('node:test').TestOptions | Rumpf} optionen
   * @param {Rumpf} [rumpf]
   */
  const test = (name, optionen, rumpf) => {
    const opt = typeof optionen === 'function' ? {} : optionen
    const fn = typeof optionen === 'function' ? optionen : rumpf
    if (!fn) throw new TypeError(`Test ohne Funktion: ${name}`)
    if (gesammelt.length === 0) queueMicrotask(anmelden)
    gesammelt.push(() => {
      nodeTest(name, opt, () => mitAufraeumen(fn))
    })
  }

  /** @param {Rumpf} fn */
  const mitAufraeumen = (fn) => {
    /** @type {Rumpf[]} */
    const danach = []
    return eigene.run(danach, async () => {
      // Alle Aufräumer laufen. Gemeldet wird der erste Fehler, also zuerst der des Tests.
      /** @type {unknown[]} */
      const fehler = []
      /** @param {Rumpf} f */
      const versuchen = async (f) => {
        try {
          await f()
        } catch (e) {
          fehler.push(e)
        }
      }
      await versuchen(fn)
      for (const f of danach.reverse()) await versuchen(f)
      if (fehler.length > 0) throw fehler[0]
    })
  }

  /**
   * Läuft nach dem Test, der es aufruft, auch nach einem roten. Zuletzt
   * Gemeldetes läuft zuerst.
   * @param {Rumpf} fn
   */
  const nachTest = (fn) => {
    const danach = eigene.getStore()
    if (!danach) throw new Error('nachTest gilt nur in einem Test')
    danach.push(fn)
  }

  return { test, nachTest }
}
