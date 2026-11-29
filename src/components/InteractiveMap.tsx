import { useEffect, useRef } from "react";
import { Issue } from "../types";
import { sanitizeImageSrc } from "../utils/sanitizer";

interface InteractiveMapProps {
  issues: Issue[];
  selectedIssueId?: string | null;
  onSelectIssue?: (issue: Issue) => void;
  onConfirmIssue?: (issueId: string) => void;
  latLngPicker?: boolean;
  onLatLngSelect?: (lat: number, lng: number, address: string) => void;
  center?: [number, number];
  zoom?: number;
  height?: string;
  showHeatmap?: boolean;
}

declare const L: any; // Leaflet is loaded globally from index.html CDN

function buildHeatmapPopupNode(
  heatLabel: string,
  count: number,
  votes: number,
  lat: number,
  lng: number,
  severityScore: number,
  topCategories: string
): HTMLElement {
  const container = document.createElement("div");
  container.className = "p-2 border-none font-sans";
  container.style.minWidth = "200px";

  const header = document.createElement("div");
  header.className = "flex items-center gap-1.5 font-display font-black text-[10px] uppercase tracking-wider text-[var(--cyan)]";
  const headerSpan = document.createElement("span");
  headerSpan.textContent = "🔥 REGIONAL TELEMETRY HEAT CELL";
  header.appendChild(headerSpan);
  container.appendChild(header);

  const labelEl = document.createElement("div");
  labelEl.className = "font-extrabold text-sm mb-1 mt-1 text-[var(--text-1)]";
  labelEl.textContent = heatLabel;
  container.appendChild(labelEl);

  const summaryEl = document.createElement("div");
  summaryEl.className = "text-[11px] text-[var(--text-2)] mb-2 leading-relaxed";
  summaryEl.append("Detected ");
  const countStrong = document.createElement("strong");
  countStrong.textContent = String(count);
  summaryEl.appendChild(countStrong);
  summaryEl.append(" infrastructure incidents with a total confidence upvote pool of ");
  const votesStrong = document.createElement("strong");
  votesStrong.textContent = String(votes);
  summaryEl.appendChild(votesStrong);
  summaryEl.append(".");
  container.appendChild(summaryEl);

  const metricsGrid = document.createElement("div");
  metricsGrid.className = "grid grid-cols-2 gap-1 text-[9px] font-mono border-t border-gray-700/20 pt-1.5 mt-1 text-gray-500";
  const coordsDiv = document.createElement("div");
  coordsDiv.textContent = `CELL: ${lat.toFixed(2)}N, ${lng.toFixed(2)}E`;
  const weightDiv = document.createElement("div");
  weightDiv.className = "text-right";
  weightDiv.textContent = `WEIGHT: ${Math.round(severityScore)}`;
  metricsGrid.appendChild(coordsDiv);
  metricsGrid.appendChild(weightDiv);
  container.appendChild(metricsGrid);

  const catsDiv = document.createElement("div");
  catsDiv.className = "text-[9px] text-[var(--cyan)] font-mono mt-1 opacity-85";
  catsDiv.textContent = `Primary: ${topCategories || "N/A"}`;
  container.appendChild(catsDiv);

  return container;
}

function buildIssuePopupNode(
  issue: Issue,
  lat: number,
  lng: number,
  badgeColor: string,
  onSelectIssue?: (issue: Issue) => void
): HTMLElement {
  const root = document.createElement("div");
  root.className = "p-2 select-none";
  root.style.minWidth = "180px";

  const safeImgUrl = sanitizeImageSrc(issue.imageUrl || issue.imageData);
  if (safeImgUrl) {
    const img = document.createElement("img");
    img.src = safeImgUrl;
    img.alt = issue.title || "Issue photo";
    img.style.width = "100%";
    img.style.height = "100px";
    img.style.objectFit = "cover";
    img.style.borderRadius = "8px";
    img.style.marginBottom = "8px";
    root.appendChild(img);
  }

  const topRow = document.createElement("div");
  topRow.className = "flex items-center gap-1 font-display font-bold text-xs uppercase mb-1 text-[var(--cyan)]";
  const catSpan = document.createElement("span");
  catSpan.textContent = issue.category || "Other";
  const priSpan = document.createElement("span");
  priSpan.style.fontSize = "9px";
  priSpan.style.background = badgeColor;
  priSpan.className = "px-1.5 py-0.5 rounded ml-auto text-white";
  priSpan.textContent = issue.priority || "Medium";
  topRow.appendChild(catSpan);
  topRow.appendChild(priSpan);
  root.appendChild(topRow);

  const titleEl = document.createElement("div");
  titleEl.className = "font-bold text-sm mb-0.5";
  titleEl.textContent = issue.title || "Untitled Grievance";
  root.appendChild(titleEl);

  const metaEl = document.createElement("div");
  metaEl.className = "text-[10px] text-gray-500 font-mono mb-1";
  const shortId = issue.complaintId?.split("_").pop() || "N/A";
  metaEl.textContent = `ID: #${shortId} | STATUS: ${issue.status || "Submitted"}`;
  root.appendChild(metaEl);

  const descEl = document.createElement("div");
  descEl.className = "text-[11px] text-[var(--text-2)] line-clamp-2 mb-2";
  descEl.textContent = issue.description || "";
  root.appendChild(descEl);

  const detailsBox = document.createElement("div");
  detailsBox.className = "text-[10px] text-gray-500 mb-3 flex flex-col gap-1 border-y border-gray-700/20 py-2";

  const addDetailRow = (label: string, val: string, extraValClass = "text-[var(--text-1)] block font-sans") => {
    const row = document.createElement("div");
    const lbl = document.createElement("span");
    lbl.className = "block mb-0.5 text-[8px] uppercase tracking-wider";
    lbl.textContent = label;
    const strong = document.createElement("strong");
    strong.className = extraValClass;
    strong.textContent = val;
    row.appendChild(lbl);
    row.appendChild(strong);
    detailsBox.appendChild(row);
  };

  addDetailRow("LANDMARK", issue.landmark || "Not provided");
  addDetailRow("AREA", issue.area || "Not provided");
  addDetailRow("ULB", issue.ulb || "Not provided");
  addDetailRow("DISTRICT", issue.district || "Not provided");
  addDetailRow("STATE", issue.state || "Not provided");
  addDetailRow("STATUS", issue.status || "Not provided", "text-[var(--text-1)] block font-sans capitalize");
  const supportCount = Number(issue.communitySupportCount) || 0;
  addDetailRow("COMMUNITY SUPPORT", `${supportCount} Confirmation${supportCount !== 1 ? "s" : ""}`);
  addDetailRow("COORDINATES", `${lat.toFixed(4)}, ${lng.toFixed(4)}`, "text-gray-600 block text-[9px] font-mono");

  root.appendChild(detailsBox);

  const footer = document.createElement("div");
  footer.className = "flex items-center justify-between mt-1";
  const authorCol = document.createElement("div");
  authorCol.className = "flex flex-col gap-0.5";

  const authorSpan = document.createElement("span");
  authorSpan.className = "text-[9px] text-gray-500";
  authorSpan.textContent = `👤 ${issue.reportedByName || "Anonymous"}`;

  const dateSpan = document.createElement("span");
  dateSpan.className = "text-[9px] text-gray-500";
  const tsVal = issue.createdAt?.seconds ? issue.createdAt.seconds * 1000 : issue.createdAt;
  const formattedDate = tsVal ? new Date(tsVal).toLocaleDateString() : "N/A";
  dateSpan.textContent = `📅 ${formattedDate}`;

  authorCol.appendChild(authorSpan);
  authorCol.appendChild(dateSpan);
  footer.appendChild(authorCol);

  const actionWrap = document.createElement("div");
  actionWrap.className = "flex items-center justify-end border-t border-gray-700/20 pt-2 mt-2";
  const detailsBtn = document.createElement("button");
  detailsBtn.type = "button";
  detailsBtn.className = "text-[10px] text-[var(--cyan)] hover:underline cursor-pointer font-bold inline-block bg-transparent border-0 p-0";
  detailsBtn.textContent = "Details →";
  if (onSelectIssue) {
    detailsBtn.addEventListener("click", () => {
      onSelectIssue(issue);
    });
  }
  actionWrap.appendChild(detailsBtn);
  footer.appendChild(actionWrap);
  root.appendChild(footer);

  return root;
}

export default function InteractiveMap({
  issues,
  selectedIssueId,
  onSelectIssue,
  onConfirmIssue,
  latLngPicker = false,
  onLatLngSelect,
  center = [16.5062, 80.6480], // Andhra Pradesh Center
  zoom = 11,
  height = "520px",
  showHeatmap = false
}: InteractiveMapProps) {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<any>(null);
  const markersRef = useRef<{ [key: string]: any }>({});
  const pickerMarkerRef = useRef<any>(null);
  const heatmapLayersRef = useRef<any[]>([]);

  useEffect(() => {
    if (!mapContainerRef.current) return;
    if (typeof L === "undefined") {
      console.warn("Leaflet Library is not loaded yet.");
      return;
    }

    // Initialize leaflet map
    const map = L.map(mapContainerRef.current).setView(center, zoom);
    mapRef.current = map;

    // Load OpenStreetMap Tiles
    const tileUrl = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";

    L.tileLayer(tileUrl, {
      attribution: '&copy; OpenStreetMap contributors'
    }).addTo(map);

    const initResizeTimer = setTimeout(() => {
      map.invalidateSize();
    }, 150);

    // If in picker mode, listen to map taps
    if (latLngPicker) {
      const defaultMarker = L.marker(center, { draggable: true }).addTo(map);
      pickerMarkerRef.current = defaultMarker;

      const reverseGeocode = async (lat: number, lng: number) => {
        try {
          const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`);
          const data = await res.json();
          const addr = data?.display_name || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
          onLatLngSelect?.(lat, lng, addr);
        } catch {
          onLatLngSelect?.(lat, lng, `${lat.toFixed(4)}, ${lng.toFixed(4)}`);
        }
      };

      map.on("click", (e: any) => {
        const { lat, lng } = e.latlng;
        defaultMarker.setLatLng([lat, lng]);
        reverseGeocode(lat, lng);
      });

      defaultMarker.on("dragend", (e: any) => {
        const { lat, lng } = e.target.getLatLng();
        reverseGeocode(lat, lng);
      });
    }

    return () => {
      clearTimeout(initResizeTimer);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Sync Heatmap and Issue Markers
  useEffect(() => {
    if (!mapRef.current || latLngPicker) return;

    // Clear old markers
    Object.values(markersRef.current).forEach((m: any) => {
      mapRef.current.removeLayer(m);
    });
    markersRef.current = {};

    // Clear old heatmap layers
    heatmapLayersRef.current.forEach((layer: any) => {
      mapRef.current.removeLayer(layer);
    });
    heatmapLayersRef.current = [];

    const priorityColors: { [key: string]: string } = {
      Critical: "#ff2d6b",
      High: "#ff7a00",
      Medium: "#00d4ff",
      Low: "#00ffa3"
    };

    const priorityWeights: { [key: string]: number } = {
      Critical: 4,
      High: 3,
      Medium: 2,
      Low: 1
    };

    // Draw Geographic Grid Clustering Heatmap when enabled
    if (showHeatmap && issues.length > 0) {
      const gridClusters: {
        [key: string]: {
          lat: number;
          lng: number;
          count: number;
          weight: number;
          votes: number;
          categoryScores: { [cat: string]: number };
        };
      } = {};

      issues.forEach((i) => {
        const lat = Number(i.latitude);
        const lng = Number(i.longitude);
        if (!lat || !lng || isNaN(lat) || isNaN(lng)) return;

        const gridLat = Math.round(lat * 40) / 40;
        const gridLng = Math.round(lng * 40) / 40;
        const cellKey = `${gridLat.toFixed(4)}_${gridLng.toFixed(4)}`;

        if (!gridClusters[cellKey]) {
          gridClusters[cellKey] = {
            lat: gridLat,
            lng: gridLng,
            count: 0,
            weight: 0,
            votes: 0,
            categoryScores: {}
          };
        }

        const pWeight = priorityWeights[i.priority] || 2;
        const votes = i.communitySupportCount || 0;
        gridClusters[cellKey].count += 1;
        gridClusters[cellKey].weight += pWeight + votes * 0.6;
        gridClusters[cellKey].votes += votes;
        gridClusters[cellKey].categoryScores[i.category] = (gridClusters[cellKey].categoryScores[i.category] || 0) + 1;
      });

      Object.values(gridClusters).forEach((cell) => {
        const severityScore = cell.weight;
        let heatColor = "#10b981";
        let heatLabel = "Low Density / Stable Zone";

        if (severityScore >= 12 || cell.count >= 4) {
          heatColor = "#ff2d6b";
          heatLabel = "Critical Hot-Zone Cluster";
        } else if (severityScore >= 6 || cell.count >= 2) {
          heatColor = "#f59e0b";
          heatLabel = "Moderate Concentration Zone";
        }

        const outerCircle = L.circle([cell.lat, cell.lng], {
          radius: 750,
          fillColor: heatColor,
          fillOpacity: 0.12,
          color: heatColor,
          weight: 0.5,
          opacity: 0.25
        }).addTo(mapRef.current);

        const midCircle = L.circle([cell.lat, cell.lng], {
          radius: 450,
          fillColor: heatColor,
          fillOpacity: 0.22,
          color: heatColor,
          weight: 1,
          opacity: 0.45
        }).addTo(mapRef.current);

        const innerCircle = L.circle([cell.lat, cell.lng], {
          radius: 220,
          fillColor: heatColor,
          fillOpacity: 0.45,
          color: heatColor,
          weight: 2,
          opacity: 0.8
        }).addTo(mapRef.current);

        const topCategories = Object.entries(cell.categoryScores)
          .sort((a, b) => b[1] - a[1])
          .map(([name, count]) => `${name} (${count})`)
          .slice(0, 2)
          .join(", ");

        const popupNode = buildHeatmapPopupNode(
          heatLabel,
          cell.count,
          cell.votes,
          cell.lat,
          cell.lng,
          severityScore,
          topCategories
        );

        innerCircle.bindPopup(popupNode);
        midCircle.bindPopup(popupNode.cloneNode(true));

        heatmapLayersRef.current.push(outerCircle);
        heatmapLayersRef.current.push(midCircle);
        heatmapLayersRef.current.push(innerCircle);
      });
    }

    // Draw standard markers
    const bounds: [number, number][] = [];

    issues.forEach((issue) => {
      const lat = Number(issue.latitude);
      const lng = Number(issue.longitude);
      if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
        console.warn(`Skipping issue ${issue.complaintId} for marker: Invalid coordinates (${issue.latitude}, ${issue.longitude})`);
        return;
      }

      const color = issue.status === "Resolved" ? "#00ffa3" : (priorityColors[issue.priority] || "#2563ff");
      const radius = issue.priority === "Critical" ? 14 : issue.priority === "High" ? 11 : 8;
      const safeVotes = Math.max(0, Number(issue.communitySupportCount) || 0);

      bounds.push([lat, lng]);

      const opacityStyle = showHeatmap ? "opacity: 0.95; transform: scale(0.9);" : "opacity: 1;";
      const customMarkerHtml = `
        <div style="position: relative; display: flex; align-items: center; justify-content: center; ${opacityStyle}">
          <div style="
            width: ${radius * 2}px; 
            height: ${radius * 2}px; 
            background: ${color}; 
            border: 2px solid #ffffff; 
            border-radius: 50%; 
            box-shadow: 0 0 10px ${color};
            display: flex;
            align-items: center;
            justify-content: center;
          ">
            <span style="font-size: 8px; color: #000; font-weight: bold;">
              ${safeVotes > 0 ? safeVotes : ""}
            </span>
          </div>
          ${safeVotes >= 7 ? `
            <div style="
              position: absolute;
              width: ${radius * 4}px;
              height: ${radius * 4}px;
              border: 2px solid #ff2d6b;
              border-radius: 50%;
              animation: ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;
            "></div>
          ` : ""}
        </div>
      `;

      const customIcon = L.divIcon({
        html: customMarkerHtml,
        className: "custom-div-icon",
        iconSize: [radius * 2, radius * 2],
        iconAnchor: [radius, radius]
      });

      const marker = L.marker([lat, lng], { icon: customIcon }).addTo(mapRef.current);
      markersRef.current[issue.complaintId] = marker;

      const popupNode = buildIssuePopupNode(issue, lat, lng, color, onSelectIssue);
      marker.bindPopup(popupNode);
    });

    if (bounds.length > 0 && !latLngPicker) {
      mapRef.current.fitBounds(L.latLngBounds(bounds), { padding: [50, 50], maxZoom: 16 });
    }
  }, [issues, showHeatmap, onSelectIssue]);

  // Center FlyTo selected issue
  useEffect(() => {
    if (!mapRef.current || !selectedIssueId || latLngPicker) return;
    const marker = markersRef.current[selectedIssueId];
    if (marker) {
      const position = marker.getLatLng();
      mapRef.current.flyTo(position, 14, { duration: 1.5 });
      marker.openPopup();
    }
  }, [selectedIssueId]);

  return (
    <div className="relative rounded-2xl overflow-hidden shadow-2xl border border-[rgba(255,255,255,0.06)]" style={{ height }}>
      <div ref={mapContainerRef} className="w-full h-full z-10" />
      <style>{`
        @keyframes ping {
          0% {
            transform: scale(0.6);
            opacity: 1;
          }
          100% {
            transform: scale(1.6);
            opacity: 0;
          }
        }
        .custom-div-icon {
          background: none !important;
          border: none !important;
        }
      `}</style>
    </div>
  );
}
