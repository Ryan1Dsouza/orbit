import "@xyflow/react/dist/style.css";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { useMemo } from "react";
import type { WorkflowGraph, WorkflowNodeDef, WorkflowStepRecord } from "./types";

interface RelayNodeData extends Record<string, unknown> {
  nodeDef: WorkflowNodeDef;
  runStatus: string;
  selected: boolean;
}

function statusClass(status: string): string {
  switch (status) {
    case "completed":
      return "rf-node-completed";
    case "failed":
    case "blocked":
      return "rf-node-error";
    case "paused":
    case "skipped":
      return "rf-node-paused";
    case "running":
      return "rf-node-running";
    default:
      return "rf-node-pending";
  }
}

function RelayNodeComponent({ data }: NodeProps<Node<RelayNodeData>>) {
  const { nodeDef, runStatus, selected } = data;
  return (
    <div
      className={`rf-node ${statusClass(runStatus)} ${selected ? "rf-node-selected" : ""}`}
    >
      <Handle type="target" position={Position.Left} className="rf-handle" />
      <div className="rf-node-top">
        <span className="rf-node-type">{nodeDef.type}</span>
        <span className="rf-node-priority">P{nodeDef.priority}</span>
      </div>
      <div className="rf-node-label">{nodeDef.label}</div>
      <div className="rf-node-bottom">
        <span className="rf-node-provider">{nodeDef.provider}</span>
        <span className="rf-node-status">{runStatus}</span>
      </div>
      <Handle type="source" position={Position.Right} className="rf-handle" />
    </div>
  );
}

const nodeTypes = { relayNode: RelayNodeComponent };

export interface WorkflowCanvasProps {
  graph: WorkflowGraph;
  steps: WorkflowStepRecord[];
  activeNodeId: string | null;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}

export function WorkflowCanvas({
  graph,
  steps,
  activeNodeId,
  selectedNodeId,
  onSelectNode,
}: WorkflowCanvasProps) {
  const statusByNode = useMemo(() => {
    const map = new Map<string, string>();
    for (const step of steps) {
      map.set(step.nodeId, step.status);
    }
    if (activeNodeId && !map.has(activeNodeId)) {
      map.set(activeNodeId, "running");
    }
    return map;
  }, [steps, activeNodeId]);

  const nodes: Array<Node<RelayNodeData>> = useMemo(
    () =>
      graph.nodes.map((nodeDef) => ({
        id: nodeDef.id,
        type: "relayNode",
        position: nodeDef.position,
        data: {
          nodeDef,
          runStatus: statusByNode.get(nodeDef.id) ?? "pending",
          selected: nodeDef.id === selectedNodeId,
        },
        draggable: true,
      })),
    [graph.nodes, statusByNode, selectedNodeId],
  );

  const edges: Edge[] = useMemo(
    () =>
      graph.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.label,
        animated: edge.kind === "failover" || edge.kind === "correction",
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color:
            edge.kind === "failover"
              ? "#c9861f"
              : edge.kind === "correction"
                ? "#1e5d9e"
                : "#0e7454",
        },
        style: {
          stroke:
            edge.kind === "failover"
              ? "#c9861f"
              : edge.kind === "correction"
                ? "#1e5d9e"
                : "#8e887b",
          strokeWidth: edge.kind === "next" ? 1.8 : 2,
          strokeDasharray: edge.kind === "correction" ? "5 4" : undefined,
        },
        labelStyle: { fill: "#171612", fontSize: 10.5, fontWeight: 600 },
        labelBgStyle: { fill: "#ffffff", fillOpacity: 0.94, stroke: "rgba(23, 22, 18, 0.14)" },
        labelBgPadding: [6, 3],
        labelBgBorderRadius: 6,
      })),
    [graph.edges],
  );

  return (
    <div className="rf-wrap" aria-label="Interactive workflow graph">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.16 }}
        minZoom={0.45}
        maxZoom={1.5}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => onSelectNode(node.id)}
      >
        <Background color="#d9d4c7" gap={18} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
