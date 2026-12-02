import { LineChart, type LineSeriesOption } from "echarts/charts";
import {
  AriaComponent,
  GridComponent,
  LegendScrollComponent,
  TooltipComponent,
  type AriaComponentOption,
  type GridComponentOption,
  type LegendComponentOption,
  type TooltipComponentOption,
} from "echarts/components";
import { init, use, type ComposeOption, type EChartsType } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";

use([
  LineChart,
  GridComponent,
  LegendScrollComponent,
  TooltipComponent,
  AriaComponent,
  CanvasRenderer,
]);

type LineSeries = { name: string; points: Array<[string, number | null]> };
type LinePlotProps = { series: LineSeries[]; height?: number; unit?: string };
type PlotOption = ComposeOption<
  | LineSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | TooltipComponentOption
  | AriaComponentOption
>;

const palette = [
  "#54ddc2",
  "#76afff",
  "#ffbf72",
  "#cba2ff",
  "#ff8f9b",
  "#9ccf7e",
];
const display = new Intl.NumberFormat(undefined, {
  maximumSignificantDigits: 5,
});

export default function LinePlot({
  series,
  height = 260,
  unit,
}: LinePlotProps) {
  const element = useRef<HTMLDivElement>(null);
  const instance = useRef<EChartsType | null>(null);

  useEffect(() => {
    const node = element.current;
    if (!node) return;
    const chart = init(node, undefined, { renderer: "canvas" });
    instance.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(node);
    return () => {
      observer.disconnect();
      instance.current = null;
      chart.dispose();
    };
  }, []);

  useEffect(() => {
    const options: PlotOption = {
      animation: false,
      useUTC: true,
      color: palette,
      aria: { enabled: true },
      grid: {
        top: unit ? 30 : 14,
        bottom: series.length > 1 ? 52 : 14,
        left: 10,
        right: 18,
        containLabel: true,
      },
      legend: {
        show: series.length > 1,
        type: "scroll",
        bottom: 8,
        textStyle: { color: "#b1bfd2" },
        pageIconColor: "#76afff",
        pageIconInactiveColor: "#53657c",
        pageTextStyle: { color: "#b1bfd2" },
      },
      tooltip: {
        trigger: "axis",
        renderMode: "richText",
        confine: true,
        valueFormatter: (value) => {
          const sample = Array.isArray(value) ? value.at(-1) : value;
          return typeof sample === "number" && Number.isFinite(sample)
            ? `${display.format(sample)}${unit ? ` ${unit}` : ""}`
            : "—";
        },
      },
      xAxis: {
        type: "time",
        axisLabel: { color: "#98a8bd", hideOverlap: true },
        axisLine: { lineStyle: { color: "#34445b" } },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        name: unit,
        nameTextStyle: { color: "#98a8bd" },
        axisLabel: {
          color: "#98a8bd",
          formatter: (value: number) => display.format(value),
        },
        splitLine: { lineStyle: { color: "#28354a" } },
        scale: true,
      },
      series: series.map(({ name, points }) => ({
        name,
        type: "line",
        data: points,
        encode: { x: 0, y: 1, tooltip: [1] },
        showSymbol: points.length <= 48,
        symbolSize: 5,
        connectNulls: false,
        lineStyle: { width: 2 },
      })),
    };
    instance.current?.setOption(options, { replaceMerge: ["series"] });
  }, [series, unit]);

  return <div ref={element} style={{ width: "100%", minWidth: 0, height }} />;
}
