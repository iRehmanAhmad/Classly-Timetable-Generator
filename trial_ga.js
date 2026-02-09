
// --- GENETIC ALGORITHM ENGINE (DAILY STATIC MODE) ---

// Helper function to safely extract periods from workload
function getWorkloadPeriods(workload, subject) {
    const count = workload[subject];
    if (!count) return 0;
    return typeof count === 'object' ? (count.periods || 0) : parseInt(count) || 0;
}

// --- GLOBAL STATE ---
let activeSpotlightTeacherId = null;

class GeneticScheduler {
    constructor(config) {
        this.config = config; // {teachers, classes, meta, assignments}
        this.populationSize = 100;
        this.mutationRate = 0.05;
        this.elitism = 5;
        this.maxGenerations = 200;
        this.population = [];
        this.generation = 0;
        this.bestGene = null;
        this.onProgress = null; // callback
        this.onFinished = null; // callback
    }

    start() {
        this.population = [];
        for (let i = 0; i < this.populationSize; i++) {
            this.population.push(this.createRandomSchedule());
        }
        this.runGeneration();
    }

    runGeneration() {
        // Sort by fitness
        this.population.sort((a, b) => this.calculateFitness(b) - this.calculateFitness(a));
        this.bestGene = this.population[0];

        // UI Callback
        if (this.onProgress) this.onProgress(this.generation, this.calculateFitness(this.bestGene));

        if (this.calculateFitness(this.bestGene) >= 0.99 || this.generation >= this.maxGenerations) {
            if (this.onFinished) this.onFinished(this.bestGene);
            return;
        }

        // Evolve
        const newPop = this.population.slice(0, this.elitism); // Elitism
        while (newPop.length < this.populationSize) {
            const p1 = this.selectParent();
            const p2 = this.selectParent();
            let child = this.crossover(p1, p2);
            if (Math.random() < this.mutationRate) child = this.mutate(child);
            newPop.push(child);
        }
        this.population = newPop;
        this.generation++;

        // Async Loop
        setTimeout(() => this.runGeneration(), 0);
    }

    // --- REPRESENTATION ---
    // Schedule = { ClassID: { PeriodIndex: { Subject, TeacherID } } } (Single Day)
    createRandomSchedule() {
        const gene = {};
        this.config.classes.forEach(c => gene[c.id] = {});

        // 1. Handle Parallel Groups First
        this.config.parallelGroups.forEach(group => {
            let qualified = this.config.teachers.filter(t =>
                group.items.every(item => t.subjects.includes(`${item.classId}-${item.subject}`))
            );

            let explicitTid = null;
            group.items.forEach(item => {
                const assigned = this.config.assignments?.[item.classId]?.[item.subject];
                if (assigned) explicitTid = assigned;
            });

            const tid = explicitTid || (qualified.length > 0 ? qualified[Math.floor(Math.random() * qualified.length)].id : null);
            if (!tid) return;

            // Intersection Logic for groups
            const groupEndP = Math.min(...group.items.map(item => {
                const cls = this.config.classes.find(c => c.id == item.classId);
                const policy = this.config.meta.levelPolicies?.[cls?.level];
                return cls?.endPeriod || (policy ? policy.endPeriod : this.config.meta.periods);
            }));

            const pRange = this.config.meta.zero ? [-1, ...Array(groupEndP).keys()] : [...Array(groupEndP).keys()];
            const availableP = pRange.filter(p => group.items.every(item => !gene[item.classId][p]));

            if (availableP.length > 0) {
                const p = availableP[Math.floor(Math.random() * availableP.length)];
                group.items.forEach(item => {
                    gene[item.classId][p] = { subject: item.subject, teacherId: tid };
                });
            }
        });

        // 2. Handle Fixed Periods
        const fixedPeriodsMap = this.config.constraints?.subjectFixedPeriods || {};
        const classSubjectConstraints = this.config.constraints?.classSubjectConstraints || {};

        this.config.classes.forEach(c => {
            Object.entries(c.workload).forEach(([sub, count]) => {
                let fixedP = null;
                const csKey = `${c.id}-${sub}`;
                if (classSubjectConstraints[csKey]?.type === 'fixed') {
                    fixedP = parseInt(classSubjectConstraints[csKey].val);
                } else if (fixedPeriodsMap[sub] !== undefined) {
                    fixedP = parseInt(fixedPeriodsMap[sub]);
                }

                if (fixedP !== null && !gene[c.id][fixedP]) {
                    let assignedTid = this.config.assignments?.[c.id]?.[sub];
                    if (!assignedTid) {
                        const qualified = this.config.teachers.filter(t => t.subjects.includes(`${c.id}-${sub}`));
                        assignedTid = qualified.length > 0 ? qualified[Math.floor(Math.random() * qualified.length)].id : null;
                    }
                    if (assignedTid) gene[c.id][fixedP] = { subject: sub, teacherId: assignedTid };
                }
            });
        });

        // 3. Handle Remaining Workload
        this.config.classes.forEach(c => {
            Object.entries(c.workload).forEach(([sub, count]) => {
                const totalPeriods = getWorkloadPeriods(c.workload, sub);
                let placedCount = 0;
                const pRangeTotal = this.config.meta.zero ? [-1, ...Array(this.config.meta.periods).keys()] : [...Array(this.config.meta.periods).keys()];
                pRangeTotal.forEach(p => {
                    if (gene[c.id][p]?.subject === sub) placedCount++;
                });

                const remaining = totalPeriods - placedCount;
                if (remaining <= 0) return;

                const policy = this.config.meta.levelPolicies?.[c.level];
                const endP = c.endPeriod || (policy ? policy.endPeriod : this.config.meta.periods);
                let availablePeriods = [];
                if (this.config.meta.zero && !gene[c.id][-1]) availablePeriods.push(-1);
                for (let p = 0; p < endP; p++) {
                    if (!gene[c.id][p]) availablePeriods.push(p);
                }

                availablePeriods.sort(() => Math.random() - 0.5);

                for (let i = 0; i < Math.min(remaining, availablePeriods.length); i++) {
                    const bestP = availablePeriods[i];
                    const assignment = this.config.assignments?.[c.id]?.[sub];
                    let assignedTid = null;

                    if (assignment) {
                        if (typeof assignment === 'string') {
                            // Simple assignment
                            assignedTid = assignment;
                        } else if (assignment.type === 'split') {
                            // Split assignment: pick teacher weighted by period count
                            const total = assignment.teachers.reduce((sum, t) => sum + t.periods, 0);
                            let rand = Math.random() * total;
                            for (const t of assignment.teachers) {
                                rand -= t.periods;
                                if (rand <= 0) {
                                    assignedTid = t.teacherId;
                                    break;
                                }
                            }
                        }
                    }

                    if (!assignedTid) {
                        const qualified = this.config.teachers.filter(t => t.subjects.includes(`${c.id}-${sub}`));
                        assignedTid = qualified.length > 0 ? qualified[Math.floor(Math.random() * qualified.length)].id : null;
                    }
                    if (assignedTid) gene[c.id][bestP] = { subject: sub, teacherId: assignedTid };
                }
            });
        });

        return gene;
    }

    calculateFitness(gene) {
        let score = 1000;
        let conflicts = 0;

        const constraints = this.config.constraints || {};

        // 1. Hard Constraint: Teacher Double Booking (Per Period)
        const periodList = this.config.meta.zero ? [-1, ...Array(this.config.meta.periods).keys()] : [...Array(this.config.meta.periods).keys()];

        for (let p of periodList) {
            const map = {};
            this.config.classes.forEach(c => {
                const slot = gene[c.id]?.[p];
                if (slot && slot.teacherId) {
                    if (!map[slot.teacherId]) map[slot.teacherId] = [];
                    map[slot.teacherId].push(c.id);
                }
            });

            Object.entries(map).forEach(([tid, classes]) => {
                if (classes.length > 1) {
                    // Check if they are in a Parallel Group together
                    const teacher = this.config.teachers.find(t => t.id == tid);

                    // Logic: If all classes in 'classes' are part of THE SAME parallel group for THIS period, it's NOT a conflict
                    let isGrouped = false;
                    const representativeSub = gene[classes[0]][p].subject;
                    const group = this.config.parallelGroups.find(g =>
                        g.items.some(i => i.classId === classes[0] && i.subject === representativeSub)
                    );

                    if (group) {
                        const groupClasses = group.items.map(i => i.classId);
                        isGrouped = classes.every(cid => groupClasses.includes(cid));
                    }

                    if (!isGrouped) {
                        conflicts += (classes.length - 1) * 100; // Increased from 10
                    }
                }
            });

            // 1b. Hard Constraint: Resource Double Booking (Labs/Rooms)
            const resUsed = {}; // { resourceName: [classIds] }
            const subjectResources = constraints.subjectResources || {};
            this.config.classes.forEach(c => {
                const slot = gene[c.id]?.[p];
                if (slot && slot.subject) {
                    const resourceNeeded = subjectResources[slot.subject];
                    if (resourceNeeded) {
                        if (!resUsed[resourceNeeded]) resUsed[resourceNeeded] = [];
                        resUsed[resourceNeeded].push(c.id);
                    }
                }
            });

            Object.entries(resUsed).forEach(([resName, classes]) => {
                if (classes.length > 1) {
                    // Check if they are in a Parallel Group (if they are grouped, they share the lab at the same time)
                    let isGrouped = false;
                    const representativeSub = gene[classes[0]][p].subject;
                    const group = this.config.parallelGroups.find(g =>
                        g.items.some(i => i.classId === classes[0] && i.subject === representativeSub)
                    );

                    if (group) {
                        const groupClasses = group.items.map(i => i.classId);
                        isGrouped = classes.every(cid => groupClasses.includes(cid));
                    }

                    if (!isGrouped) {
                        conflicts += (classes.length - 1) * 100; // Increased from 20
                    }
                }
            });
        }

        const classUnavailable = constraints.classUnavailable || {};
        const levelPolicies = this.config.meta.levelPolicies || {};

        this.config.classes.forEach(c => {
            const unavailable = classUnavailable[c.id] || [];
            const policy = levelPolicies[c.level];
            // PRIORITY: Class-specific endPeriod > Level Policy > Global periods
            const endP = c.endPeriod || (policy ? policy.endPeriod : this.config.meta.periods);

            for (let p of periodList) {
                if (gene[c.id]?.[p]) {
                    // Specific block or End Time violation
                    if (unavailable.includes(p) || (p + 1 > endP)) {
                        conflicts += 100;
                    }
                }
            }
        });

        this.config.teachers.forEach(t => {
            let daily = 0;
            const teacherMax = constraints.teacherMax || {};
            const customMax = teacherMax[t.id];
            const max = (customMax !== undefined) ? customMax : t.max;

            for (let p of periodList) {
                let isTeaching = false;
                this.config.classes.forEach(c => {
                    if (gene[c.id][p]?.teacherId === t.id) isTeaching = true;
                });
                if (isTeaching) daily++;
            }
            if (daily > max) conflicts += (daily - max) * 50; // Increased from 15
        });

        // 3. Soft Constraints: Subject Priority & Global Teacher Rules
        const teacherRules = constraints.teacherRules || { maxConsecutive: 3 };
        const fixedPeriods = constraints.subjectFixedPeriods || {};

        this.config.classes.forEach(c => {
            for (let p of periodList) {
                const slot = gene[c.id][p];
                if (!slot) continue;

                // 3a. Subject Priority
                const subjectPriority = constraints.subjectPriority || {};
                let priority = subjectPriority[slot.subject];
                if (priority === 'Morning') priority = 'morning';
                if (priority === 'Double') priority = 'consecutive';

                if (priority === 'morning' && p > 3) {
                    conflicts += 10; // Increased penalty for morning subjects in afternoon
                }

                if (priority === 'consecutive') {
                    // Check neighbors
                    const pList = this.config.meta.zero ? [-1, ...Array(this.config.meta.periods).keys()] : [...Array(this.config.meta.periods).keys()];
                    const pIdxInList = pList.indexOf(p);
                    const prevP = pList[pIdxInList - 1];
                    const nextP = pList[pIdxInList + 1];

                    const prev = prevP !== undefined ? gene[c.id][prevP] : null;
                    const next = nextP !== undefined ? gene[c.id][nextP] : null;
                    if (prev?.subject !== slot.subject && next?.subject !== slot.subject) {
                        conflicts += 20; // Penalty for isolated subjects that prefer double slots
                    }
                }

                // 3b. Fixed Periods (Verification Penalty)
                if (fixedPeriods[slot.subject] !== undefined && fixedPeriods[slot.subject] != p) {
                    conflicts += 100; // Increased from 20
                }
            }
        });

        // 4. Teacher Consecutive Teaching Rule
        this.config.teachers.forEach(t => {
            let consecutive = 0;
            for (let p of periodList) {
                let isTeaching = false;
                this.config.classes.forEach(c => {
                    if (gene[c.id][p]?.teacherId === t.id) isTeaching = true;
                });

                if (isTeaching) {
                    consecutive++;
                    if (consecutive > teacherRules.maxConsecutive) {
                        conflicts += (consecutive - teacherRules.maxConsecutive) * 10;
                    }
                } else {
                    consecutive = 0;
                }
            }
        });

        // 5. Class Teacher Rule (P1 Anchoring)
        if (this.config.meta.classTeacherEnabled) {
            this.config.classes.forEach(c => {
                const ctId = this.config.classTeachers[c.id];
                if (ctId) {
                    const startP = this.config.meta.zero ? -1 : 0;
                    const firstPeriod = gene[c.id][startP];
                    if (firstPeriod?.teacherId != ctId) {
                        conflicts += 100;
                    }
                }
            });
        }

        // 6. Teacher Unavailable Periods
        const teacherUnavailable = constraints.teacherUnavailable || {};
        this.config.teachers.forEach(t => {
            const unavailable = teacherUnavailable[t.id];
            if (unavailable && unavailable.length > 0) {
                for (let p of periodList) {
                    // If teacher is assigned in an unavailable period
                    let isTeaching = false;
                    this.config.classes.forEach(c => {
                        if (gene[c.id][p]?.teacherId === t.id) isTeaching = true;
                    });

                    if (isTeaching && unavailable.includes(p)) {
                        conflicts += 100; // Strong penalty
                    }
                }
            }
        });

        // 7. Class-Specific Subject Constraints
        const classSubjectConstraints = constraints.classSubjectConstraints || {};
        // { "classId-subject": { type: 'fixed', val: pIndex } }

        Object.entries(classSubjectConstraints).forEach(([key, rule]) => {
            const parts = key.split('-');
            const cid = parts[0];
            const sub = parts.slice(1).join('-');
            if (rule.type === 'fixed') {
                const p = parseInt(rule.val);
                const slot = gene[cid]?.[p];
                if (slot?.subject !== sub) {
                    conflicts += 100; // Strong penalty
                }
            }
        });

        // 8. Split Assignment Constraints
        Object.entries(this.config.assignments || {}).forEach(([cid, subjects]) => {
            Object.entries(subjects).forEach(([sub, assignment]) => {
                if (assignment && typeof assignment === 'object' && assignment.type === 'split') {
                    // Count how many periods each teacher actually got
                    const actualCounts = {};
                    assignment.teachers.forEach(t => {
                        actualCounts[t.teacherId] = { expected: t.periods, actual: 0 };
                    });

                    periodList.forEach(p => {
                        const slot = gene[cid]?.[p];
                        if (slot && slot.subject === sub && actualCounts[slot.teacherId]) {
                            actualCounts[slot.teacherId].actual++;
                        }
                    });

                    // Penalize mismatches
                    Object.values(actualCounts).forEach(count => {
                        const diff = Math.abs(count.expected - count.actual);
                        conflicts += diff * 100; // Strong penalty for split mismatch
                    });
                }
            });
        });

        score -= (conflicts * 20);
        return Math.max(0, score) / 1000;
    }

    selectParent() {
        const k = 5;
        let best = this.population[Math.floor(Math.random() * this.population.length)];
        for (let i = 0; i < k - 1; i++) {
            const cand = this.population[Math.floor(Math.random() * this.population.length)];
            if (this.calculateFitness(cand) > this.calculateFitness(best)) best = cand;
        }
        return best;
    }

    crossover(p1, p2) {
        const child = {};
        const classes = this.config.classes.map(c => c.id);
        classes.forEach(cid => {
            const source = (Math.random() > 0.5) ? p1 : p2;
            child[cid] = JSON.parse(JSON.stringify(source[cid]));
        });
        return child;
    }

    mutate(gene) {
        const classes = this.config.classes;
        const c = classes[Math.floor(Math.random() * classes.length)];
        const policy = this.config.meta.levelPolicies?.[c.level];
        const endP = c.endPeriod || (policy ? policy.endPeriod : this.config.meta.periods);
        const pRange = this.config.meta.zero ? [-1, ...Array(endP).keys()] : [...Array(endP).keys()];

        const p1 = pRange[Math.floor(Math.random() * pRange.length)];
        const p2 = pRange[Math.floor(Math.random() * pRange.length)];

        if (p1 === undefined || p2 === undefined || p1 === p2) return gene;

        const classSubjectConstraints = this.config.constraints?.classSubjectConstraints || {};
        const isFixed = (cid, p) => {
            const slot = gene[cid][p];
            if (!slot) return false;
            const rule = classSubjectConstraints[`${cid}-${slot.subject}`];
            return (rule && rule.type === 'fixed' && parseInt(rule.val) === p);
        };

        // Don't mutate if either slot contains a fixed-period subject in its assigned spot
        if (isFixed(c.id, p1) || isFixed(c.id, p2)) return gene;

        const slot1 = gene[c.id][p1];
        const sub1 = slot1?.subject;
        const group1 = sub1 ? this.config.parallelGroups.find(g => g.items.some(i => i.classId === c.id && i.subject === sub1)) : null;

        if (group1) {
            // Swap entire group. BUT only if p2 is ALSO valid for ALL classes in the group
            const groupCanMoveToP2 = group1.items.every(item => {
                const cls = this.config.classes.find(cl => cl.id == item.classId);
                const pol = this.config.meta.levelPolicies?.[cls?.level];
                const eP = cls?.endPeriod || (pol ? pol.endPeriod : this.config.meta.periods);
                return p2 < eP;
            });

            if (groupCanMoveToP2) {
                group1.items.forEach(item => {
                    const s1 = gene[item.classId][p1];
                    const s2 = gene[item.classId][p2];
                    gene[item.classId][p1] = s2;
                    gene[item.classId][p2] = s1;
                });
            }
        } else {
            // Solo swap
            const slot2 = gene[c.id][p2];
            gene[c.id][p1] = slot2;
            gene[c.id][p2] = slot1;
        }

        return gene;
    }
}

// --- RENDER TIMETABLE (SINGLE STATIC MASTER) ---
window.renderTimetable = function (gene, subsetClasses = null, returnHtml = false) {
    const m = store.meta;
    const isTeacherView = store.viewType === 'teacher';
    const rowsToRender = subsetClasses || (isTeacherView ? store.teachers : store.classes);

    // Dynamic Scaling Calculation based on Row Count
    const rowCount = rowsToRender.length;
    let rowH = 75;
    let subFS = 1.05;
    let detFS = 0.75;
    let cellPadding = 10;
    let labelFS = 1.05;

    if (rowCount > 8) {
        const factor = Math.min(1, (rowCount - 8) / 12); // Interpolate from 8 to 20 rows
        rowH = Math.round(75 - (factor * 33)); // 75px -> 42px
        subFS = (1.05 - (factor * 0.2)).toFixed(2); // 1.05rem -> 0.85rem
        detFS = (0.75 - (factor * 0.1)).toFixed(2); // 0.75rem -> 0.65rem
        labelFS = (1.05 - (factor * 0.15)).toFixed(2); // 1.05rem -> 0.9rem
        cellPadding = Math.round(10 - (factor * 5)); // 10px -> 5px
    }

    // --- PARALLEL GROUP COLOR MAPPING ---
    const parallelColorMap = {}; // { "classId-subject": "color" }

    // Helper to generate consistent pastel color from string
    function getPastelColor(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            hash = str.charCodeAt(i) + ((hash << 5) - hash);
        }
        const hue = Math.abs(hash % 360);
        return `hsl(${hue}, 70%, 85%)`; // Pastel HSL
    }

    if (store.parallelGroups && store.parallelGroups.length > 0) {
        store.parallelGroups.forEach(group => {
            const groupColor = getPastelColor(group.id || JSON.stringify(group));
            group.items.forEach(item => {
                parallelColorMap[`${item.classId}-${item.subject}`] = groupColor;
            });
        });
    }

    // 1. Calculate Times
    const times = [];
    const periods = store.meta.zero ? [-1, ...Array(m.periods).keys()] : [...Array(m.periods).keys()];

    let [h, min] = (m.startTime || "07:30").split(':').map(Number);
    let currentMin = h * 60 + min;

    // Zero Period Calculation
    let zeroTime = "";
    if (m.zero) {
        let dur = parseInt(m.dur1);
        let startT = formatTime(currentMin - dur);
        let endT = formatTime(currentMin);
        zeroTime = `${startT}-${endT}`;
    }

    // Add Assembly
    let assemblyTime = "";
    if (m.assembly > 0) {
        let start = formatTime(currentMin);
        currentMin += parseInt(m.assembly);
        let end = formatTime(currentMin);
        assemblyTime = `${start}-${end}`;
    }

    let breakTime = "";
    // Generate regular Time Slots
    for (let i = 1; i <= m.periods; i++) {
        let dur = (i <= m.breakAfter) ? parseInt(m.dur1) : parseInt(m.dur2);
        let startT = formatTime(currentMin);
        currentMin += dur;
        let endT = formatTime(currentMin);
        times.push(`${startT}-${endT}`);
        if (i == m.breakAfter) {
            let bStart = formatTime(currentMin);
            currentMin += parseInt(m.breakLen);
            let bEnd = formatTime(currentMin);
            breakTime = `${bStart}-${bEnd}`;
        }
    }

    function formatTime(totalMin) {
        let h = Math.floor(totalMin / 60);
        let min = totalMin % 60;
        let ampm = h >= 12 ? 'PM' : 'AM';
        if (h > 12) h -= 12;
        if (h === 0) h = 12;
        return `${h}:${min.toString().padStart(2, '0')} ${ampm}`;
    }

    // --- CONFLICT COUNTER ---
    let totalConflicts = 0;
    periods.forEach(pNum => {
        const busyMap = {};
        store.classes.forEach(c => {
            const s = gene[c.id]?.[pNum];
            if (s && s.teacherId) {
                if (!busyMap[s.teacherId]) busyMap[s.teacherId] = [];
                busyMap[s.teacherId].push(c.id);
            }
        });
        Object.values(busyMap).forEach(ids => {
            if (ids.length > 1) {
                const isParallel = ids.every(id => {
                    return store.parallelGroups.some(g => g.items.some(i => i.classId === id) && ids.length === g.items.length);
                });
                if (!isParallel) totalConflicts += (ids.length - 1);
            }
        });
    });

    // 2. Build HTML
    const html = `
    <div id="view-result" class="view active">
        <div class="card no-print" style="border-left: 5px solid var(--primary); padding: 12px 20px; background:var(--surface)">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:20px">
                
                <!-- Left: Title & Version Switcher -->
                <div style="display:flex; align-items:center; gap:15px">
                    <h2 style="margin:0; font-size:1.3rem; color:var(--text); font-weight:800; white-space:nowrap">Generated Timetable</h2>
                    
                    <div style="display:flex; align-items:center; gap:8px; background:var(--surface-alt); padding:4px 8px; border-radius:12px; border:1px solid var(--border)">
                        <span style="font-size:0.85rem; opacity:0.7; font-weight:600">v:</span>
                        <select onchange="window.selectVersion(this.value)" 
                                style="background:transparent; border:none; font-size:0.85rem; font-weight:700; color:var(--primary); cursor:pointer; padding-right:5px">
                            ${[...store.versions].reverse().map((v, i) => {
        const realIdx = store.versions.indexOf(v);
        return `
                                <option value="${v.id}" ${store.lastGene === v.gene ? 'selected' : ''}>
                                    V${realIdx + 1} (${v.fitness}%)
                                </option>
                            `}).join('')}
                        </select>
                    </div>

                    <div style="background:var(--surface-alt); padding:3px; border-radius:10px; display:flex; gap:2px; border:1px solid var(--border); margin-left:10px">
                        <button class="view-type-toggle ${!isTeacherView ? 'active' : ''}" onclick="window.toggleViewType('class')" style="font-size:0.8rem; padding: 5px 10px">📦 Class</button>
                        <button class="view-type-toggle ${isTeacherView ? 'active' : ''}" onclick="window.toggleViewType('teacher')" style="font-size:0.8rem; padding: 5px 10px">👔 Teacher</button>
                    </div>
                </div>
                
                <!-- Right: Actions -->
                <div style="display:flex; gap:15px; align-items:center">
                    <!-- Export Actions -->
                    <div style="display:flex; background:var(--surface-alt); padding:3px; border-radius:10px; gap:4px; border:1px solid var(--border)">
                        <button class="btn btn-secondary btn-sm" onclick="window.print()" title="Print" style="padding: 6px 12px; font-size:0.8rem; display:flex; align-items:center; gap:6px">🖨️ Print</button>
                        <button class="btn btn-secondary btn-sm" onclick="window.exportTeacherCards()" style="color:#0891b2; padding: 6px 12px; font-size:0.8rem; display:flex; align-items:center; gap:6px" title="Teacher Cards">👨‍🏫 Cards</button>
                        <button class="btn btn-secondary btn-sm" onclick="window.exportTimetableExcel()" style="color:#10b981; padding: 6px 12px; font-size:0.8rem; display:flex; align-items:center; gap:6px" title="Excel Labels">📗 Excel</button>
                        <button class="btn btn-secondary btn-sm" onclick="downloadPDF()" title="PDF" style="padding: 6px 12px; font-size:0.8rem; display:flex; align-items:center; gap:6px">📄 PDF</button>
                    </div>
                    
                    <button class="btn btn-primary btn-sm" onclick="nav('generate')" style="background:var(--primary); padding: 8px 14px; font-size:0.8rem; font-weight:700; display:flex; align-items:center; gap:6px">✨ Generate New</button>
                </div>
            </div>
        </div>

        <div class="print-scale-container" style="transform: scale(${store.preferences.printScale || 1.0}); transform-origin: top center">
            <div class="print-container ${store.preferences.ecoPrint ? 'eco-print' : ''}" id="timetable-print-area" style="background:#fff; color:#000; padding:15px 25px; border-radius:16px; font-family: 'Segoe UI', Inter, system-ui, sans-serif; box-shadow:0 10px 30px rgba(0,0,0,0.08); border: 1px solid #e2e8f0; margin-bottom: 30px;">
            <!-- HEADER (Compact 1-Line) -->
            <div style="background:#fff; color:#000; padding:5px 0 12px; text-align:center; margin-bottom:15px; display:flex; align-items:center; justify-content:center; gap:25px; border-bottom:3px solid #1e293b">
                ${store.meta.logo ? `<img src="${store.meta.logo}" style="height:60px; width:auto; max-width:180px; object-fit:contain">` : ''}
                <div style="text-align:center">
                    <h1 style="margin:0; font-size:2rem; font-weight:900; text-transform:uppercase; letter-spacing:1.5px; color:#1e293b; line-height:1.1">
                        ${store.meta.name || 'SCHOOL TIMETABLE'}
                    </h1>
                </div>
            </div>

            <!-- LAYOUT TABLE -->
            <table style="width:100%; border-collapse:separate; border-spacing:5px; text-align:center; table-layout: fixed; font-size:${subFS}rem">
                <thead>
                     <tr style="background:#f8fafc; color:#1e293b; height:60px">
                        <th style="border:1px solid #e2e8f0; border-radius:10px; width:150px; font-size:1.1rem; padding:8px; font-weight:900; background:#f1f5f9">${isTeacherView ? 'Teacher' : 'Class'}</th>
                        <th style="width:50px"></th> <!-- Assembly gap -->
                        
                        <!-- Period Headers -->
                        ${periods.map((pNum, i) => {
            let th = '';
            const hdrStyle = `border:1px solid #e2e8f0; border-radius:10px; background:#f8fafc; padding:10px; width: 100px;`;
            if (pNum === -1) {
                th = `
                            <th style="${hdrStyle}">
                                <div style="font-weight:900; color:var(--primary); font-size:0.9rem">ZERO</div>
                                <div style="font-size:0.75rem; font-weight:600; opacity:0.8; margin-top:3px">${zeroTime}</div>
                            </th>`;
            } else {
                th = `
                            <th style="${hdrStyle}">
                                <div style="font-weight:900; color:var(--primary); font-size:1.05rem">${pNum + 1}</div>
                                <div style="font-size:0.75rem; font-weight:600; opacity:0.8; margin-top:3px">${times[pNum] || ''}</div>
                            </th>`;
            }

            if (pNum == m.breakAfter) {
                th += `<th style="width:50px"></th>`;
            }
            return th;
        }).join('')}
                    </tr>
                </thead>
                <tbody>
                    ${rowsToRender.map((rowItem, rIdx) => {
            let rowLabel = rowItem.name;

            return `
                        <tr style="height:${rowH}px" data-cid="${!isTeacherView ? rowItem.id : ''}" data-tid="${isTeacherView ? rowItem.id : ''}">
                            <!-- Label -->
                            <td style="background:#f1f5f9; color:#1e293b; font-weight:900; border-radius:10px; border:1px solid #e2e8f0; padding:${cellPadding}px; font-size:${labelFS}rem">${rowLabel}</td>
                            
                            <!-- Static Column (Assembly) -->
                            ${rIdx === 0 ? `
                                <td rowspan="${rowsToRender.length}" style="background:#f8fafc; color:#64748b; border:1px solid #e2e8f0; border-radius:12px; position:relative; overflow:hidden">
                                    <div style="position:absolute; top:50%; left:50%; transform:translate(-50%, -50%) rotate(-90deg); white-space:nowrap; font-weight:900; font-size:1.2rem; letter-spacing:5px; text-transform:uppercase; color:#94a3b8; width: 33vh; text-align:center">
                                        ASSEMBLY <span style="font-size:0.85rem; font-weight:700; margin-left:12px; letter-spacing:1.5px">${assemblyTime}</span>
                                    </div>
                                </td>
                            ` : ''}

                            <!-- Dynamic Periods -->
                            ${periods.map((pNum, i) => {
                let cellHtml = '';
                let slot = null;
                let currentClass = null;
                let currentTeacher = null;

                if (isTeacherView) {
                    currentTeacher = rowItem;
                    const targetClass = store.classes.find(c => gene[c.id]?.[pNum]?.teacherId === currentTeacher.id);
                    if (targetClass) {
                        slot = gene[targetClass.id][pNum];
                        currentClass = targetClass;
                    }
                } else {
                    currentClass = rowItem;
                    slot = gene[currentClass.id]?.[pNum];
                    if (slot) currentTeacher = store.teachers.find(x => x.id === slot.teacherId);
                }

                if (!slot) {
                    cellHtml = `<td class="timetable-slot" 
                                onclick="window.spotlightTeacher(null)"
                                ondragover="handleDragOver(event)"
                                ondragenter="handleDragEnter(event, '${isTeacherView ? 'none' : currentClass.id}', ${pNum})"
                                ondragleave="handleDragLeave(event)"
                                ondrop="handleDrop(event, '${isTeacherView ? 'none' : currentClass.id}', ${pNum})"
                                style="background:#f9fafb; opacity:0.35; border-radius:10px; cursor:pointer" title="Click to Clear Spotlight"></td>`;
                } else {
                    const t = currentTeacher;
                    const spotlightClass = (t && activeSpotlightTeacherId === String(t.id)) ? 'spotlight-active' : '';
                    const dimmedClass = (activeSpotlightTeacherId && t && activeSpotlightTeacherId !== String(t.id)) ? 'dimmed' : '';

                    let bgColor = '#ffffff'; // Default White

                    if (slot && slot.subject) {
                        // 1. Determine Base Color (Teacher View vs Class View)
                        if (isTeacherView) {
                            bgColor = '#ffffff'; // Keep teachers clean
                        } else {
                            // Class View: Check for Parallel Group Override first
                            const pKey = `${currentClass.id}-${slot.subject}`;
                            if (parallelColorMap[pKey]) {
                                bgColor = parallelColorMap[pKey];
                            }
                        }
                    }

                    // 2. Heatmap Override (Conflicts) - Applied LAST
                    if (store.showHeatmap && t) {
                        const teacherConflict = store.classes.some(otherC =>
                            otherC.id !== currentClass.id &&
                            gene[otherC.id]?.[pNum]?.teacherId === t.id &&
                            !store.parallelGroups.some(g => g.items.some(i => i.classId === currentClass.id) && g.items.some(i => i.classId === otherC.id))
                        );
                        if (teacherConflict) bgColor = '#fee2e2';
                    }

                    cellHtml = `
                                    <td draggable="true" 
                                        class="timetable-slot ${spotlightClass} ${dimmedClass}"
                                        ondragstart="handleDragStart(event, '${currentClass.id}', ${pNum})"
                                        ondragover="handleDragOver(event)"
                                        ondragenter="handleDragEnter(event, '${currentClass.id}', ${pNum})"
                                        ondragleave="handleDragLeave(event)"
                                        ondrop="handleDrop(event, '${currentClass.id}', ${pNum})"
                                        style="background:${bgColor}; cursor:pointer; border-radius:10px; border: 1px solid rgba(0,0,0,0.03)"
                                        onclick="window.spotlightTeacher('${t ? t.id : ''}')"
                                        title="Click to Spotlight Teacher">
                                        <div style="font-weight:900; color:#1e293b; font-size:${subFS}rem; margin-bottom:2px; line-height:1.1">${slot.subject}</div>
                                        <div style="font-size:${detFS}rem; color:#64748b; font-weight:800; text-transform:uppercase; letter-spacing:0.5px">
                                            ${isTeacherView ? (currentClass.name + "-" + currentClass.sec) : (t ? t.name : 'Unknown')}
                                        </div>
                                    </td>`;
                }

                if (pNum == m.breakAfter) {
                    if (rIdx === 0) {
                        cellHtml += `
                        <td rowspan="${rowsToRender.length}" style="background:#f8fafc; color:#64748b; border:1px solid #e2e8f0; border-radius:12px; position:relative; overflow:hidden">
                            <div style="position:absolute; top:50%; left:50%; transform:translate(-50%, -50%) rotate(-90deg); white-space:nowrap; font-weight:900; font-size:1.2rem; letter-spacing:5px; text-transform:uppercase; color:#94a3b8; width: 33vh; text-align:center">
                                BREAK <span style="font-size:0.85rem; font-weight:700; margin-left:12px; letter-spacing:1.5px">${breakTime}</span>
                            </div>
                        </td>`;
                    }
                }
                return cellHtml;
            }).join('')}
                        </tr>
                        `;
        }).join('')}
                </tbody>
            </table>

            <div class="no-print" style="margin-top:30px; text-align:right; font-size:0.9rem; color:#94a3b8; border-top:2px solid #f1f5f9; padding-top:12px; font-weight:500">
                Premium Engine 🚀 Powered by <b>RehmanAhmad.pro</b> | ${new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })}
            </div>
        </div>

        <div class="card no-print" style="margin-top:20px; display:flex; justify-content:center; gap:25px; padding:20px; background:var(--surface-alt); border:1px solid var(--border); border-radius:16px">
             ${activeSpotlightTeacherId ? `
             <button class="btn btn-sm" onclick="window.spotlightTeacher(null)" style="background:#f1f5f9; color:#64748b; font-weight:700; border-radius:10px; border:1px solid #e2e8f0; padding:10px 15px">✕ Clear Spotlight</button>
             ` : ''}
        </div>
    </div>
    `;

    const container = document.createElement('div');
    container.innerHTML = html.trim();
    const resultElement = container.firstElementChild;

    if (returnHtml) return resultElement;

    console.log('[DEBUG] renderTimetable: Starting view activation');
    console.log('[DEBUG] resultElement:', resultElement);
    console.log('[DEBUG] resultElement.id:', resultElement.id);
    console.log('[DEBUG] resultElement.classList:', resultElement.classList);

    const res = document.getElementById('view-result');
    if (res) {
        console.log('[DEBUG] Removing existing view-result');
        res.remove();
    }

    const generateView = document.getElementById('view-generate');
    if (generateView) {
        console.log('[DEBUG] Removing active from view-generate');
        generateView.classList.remove('active');
    } else {
        console.warn('[DEBUG] view-generate not found!');
    }

    const mainContainer = document.querySelector('.main');
    console.log('[DEBUG] mainContainer:', mainContainer);

    if (mainContainer) {
        mainContainer.appendChild(resultElement);
        console.log('[DEBUG] Appended resultElement to main');

        resultElement.classList.add('active');
        console.log('[DEBUG] Added active class to resultElement');
        console.log('[DEBUG] resultElement.classList after add:', resultElement.classList);
    } else {
        console.error('[DEBUG] .main container not found!');
    }

    // --- DELIGHTERS MOVED TO triggerCelebration() ---

    // --- COMMAND CENTER ACTIVATION ---
    document.body.classList.add('sidebar-dash-active');
    console.log('[DEBUG] Added sidebar-dash-active to body');

    if (window.renderSidebarDashboard) {
        window.renderSidebarDashboard();
        console.log('[DEBUG] Called renderSidebarDashboard');
    }

    console.log('[DEBUG] renderTimetable: Complete');
    return totalConflicts;
}

// --- PROFESSIONAL EXPORT SUITE ---
window.exportTeacherCards = function () {
    if (!store.lastGene) return showToast('Generate timetable first', 'danger');
    const win = window.open('', '_blank');
    let cardsHtml = `
    <html>
        <head>
            <title>Teacher Duty Cards</title>
            <style>
                body { font-family: 'Segoe UI', system-ui, sans-serif; padding: 20px; background: #f8fafc; color: #1e293b; }
                .card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 20px; }
                .card { background: white; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1); break-inside: avoid; border-top: 4px solid #2563eb; }
                .header { text-align: center; border-bottom: 1px solid #f1f5f9; margin-bottom: 15px; padding-bottom: 10px; }
                .school { font-weight: 800; font-size: 1rem; color: #2563eb; text-transform: uppercase; letter-spacing: 0.5px; }
                .name { font-size: 1.25rem; font-weight: 700; margin: 8px 0; color: #0f172a; }
                table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
                th, td { border: 1px solid #f1f5f9; padding: 8px; text-align: center; }
                th { background: #f8fafc; color: #64748b; text-transform: uppercase; font-size: 0.7rem; letter-spacing: 1px; }
                .no-print { margin-bottom: 30px; text-align: center; }
                @media print { body { background: white; padding: 0; } .no-print { display: none; } .card { box-shadow: none; border: 1px solid #000; } }
            </style>
        </head>
        <body>
            <div class="no-print">
                <button onclick="window.print()" style="padding: 12px 24px; background: #2563eb; color: white; border: none; border-radius: 8px; cursor: pointer; font-weight: 600; box-shadow: 0 4px 6px rgba(37,99,235,0.2)">🖨️ Print Teacher Cards</button>
            </div>
            <div class="card-grid">
    `;
    const periodList = store.meta.zero ? [-1, ...Array(store.meta.periods).keys()] : [...Array(store.meta.periods).keys()];
    store.teachers.forEach(t => {
        cardsHtml += `<div class="card"><div class="header"><div class="school">${store.meta.name || 'Timetable AI'}</div><div class="name">${t.name}</div><div style="font-size: 0.75rem; color: #64748b; font-weight: 600;">Faculty Schedule</div></div><table><thead><tr><th>Period</th><th>Class</th><th>Subject</th></tr></thead><tbody>`;
        periodList.forEach(p => {
            let assignedClass = null, sub = null;
            store.classes.forEach(c => {
                const slot = store.lastGene[c.id]?.[p];
                if (slot && slot.teacherId == t.id) { assignedClass = `${c.name}-${c.sec}`; sub = slot.subject; }
            });
            if (assignedClass) cardsHtml += `<tr><td style="font-weight:bold">${p === -1 ? 'Zero' : p + 1}</td><td>${assignedClass}</td><td style="color:#2563eb; font-weight:600">${sub}</td></tr>`;
        });
        cardsHtml += `</tbody></table></div>`;
    });
    cardsHtml += `</div></body></html>`;
    win.document.write(cardsHtml); win.document.close();
};

window.exportStudentCards = function () {
    if (!store.lastGene) return showToast('Generate timetable first', 'danger');
    const win = window.open('', '_blank');
    let cardsHtml = `
    <html>
        <head>
            <title>Student Class Cards</title>
            <style>
                body { font-family: 'Segoe UI', system-ui, sans-serif; padding: 20px; background: #f8fafc; color: #1e293b; }
                .card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 20px; }
                .card { background: white; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1); break-inside: avoid; border-top: 4px solid #0891b2; }
                .header { text-align: center; border-bottom: 1px solid #f1f5f9; margin-bottom: 15px; padding-bottom: 10px; }
                .school { font-weight: 800; font-size: 1rem; color: #0891b2; text-transform: uppercase; letter-spacing: 0.5px; }
                .class-name { font-size: 1.25rem; font-weight: 700; margin: 8px 0; color: #0f172a; }
                table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
                th, td { border: 1px solid #f1f5f9; padding: 8px; text-align: center; }
                th { background: #f8fafc; color: #64748b; text-transform: uppercase; font-size: 0.7rem; letter-spacing: 1px; }
                .no-print { margin-bottom: 30px; text-align: center; }
                @media print { body { background: white; padding: 0; } .no-print { display: none; } .card { box-shadow: none; border: 1px solid #000; } }
            </style>
        </head>
        <body>
            <div class="no-print">
                <button onclick="window.print()" style="padding: 12px 24px; background: #0891b2; color: white; border: none; border-radius: 8px; cursor: pointer; font-weight: 600; box-shadow: 0 4px 6px rgba(8,145,178,0.2)">🖨️ Print Student Cards</button>
            </div>
            <div class="card-grid">
    `;
    const periodList = store.meta.zero ? [-1, ...Array(store.meta.periods).keys()] : [...Array(store.meta.periods).keys()];
    store.classes.forEach(c => {
        cardsHtml += `<div class="card"><div class="header"><div class="school">${store.meta.name || 'Timetable AI'}</div><div class="class-name">${c.name} - ${c.sec}</div><div style="font-size: 0.75rem; color: #64748b; font-weight: 600;">Class Schedule</div></div><table><thead><tr><th>Period</th><th>Subject</th><th>Teacher</th></tr></thead><tbody>`;
        periodList.forEach(p => {
            const slot = store.lastGene[c.id]?.[p];
            const t = slot ? store.teachers.find(x => x.id === slot.teacherId) : null;
            cardsHtml += `<tr><td style="font-weight:bold">${p === -1 ? 'Zero' : p + 1}</td><td>${slot ? `<b>${slot.subject}</b>` : '<span style="color:#cbd5e1">-</span>'}</td><td style="font-size:0.7rem; color:#64748b">${t ? t.name : '-'}</td></tr>`;
        });
        cardsHtml += `</tbody></table></div>`;
    });
    cardsHtml += `</div></body></html>`;
    win.document.write(cardsHtml); win.document.close();
};

// --- EXCEL EXPORT ---
window.exportTimetableExcel = function () {
    if (!store.lastGene) return showToast('No timetable generated yet.', 'danger');
    const wb = XLSX.utils.book_new();
    const periods = store.meta.zero ? [-1, ...Array(store.meta.periods).keys()] : [...Array(store.meta.periods).keys()];
    const masterData = [['Class', ...periods.map(p => p === -1 ? 'Zero Period' : `Period ${p + 1}`)]];
    store.classes.forEach(c => {
        const row = [c.name + ' - ' + c.sec];
        periods.forEach(p => {
            const slot = store.lastGene[c.id]?.[p];
            if (slot) {
                const t = store.teachers.find(x => x.id === slot.teacherId);
                row.push(`${slot.subject} (${t ? t.name : '?'})`);
            } else { row.push(''); }
        });
        masterData.push(row);
    });
    const wsMaster = XLSX.utils.aoa_to_sheet(masterData);
    XLSX.utils.book_append_sheet(wb, wsMaster, "Master Timetable");
    const teacherData = [['Teacher', ...periods.map(p => p === -1 ? 'Zero Period' : `Period ${p + 1}`)]];
    store.teachers.forEach(t => {
        const row = [t.name];
        periods.forEach(p => {
            let cell = '';
            store.classes.forEach(c => {
                const slot = store.lastGene[c.id]?.[p];
                if (slot && slot.teacherId === t.id) {
                    cell = `${c.name} - ${c.sec} (${slot.subject})`;
                }
            });
            row.push(cell);
        });
        teacherData.push(row);
    });
    const wsTeachers = XLSX.utils.aoa_to_sheet(teacherData);
    XLSX.utils.book_append_sheet(wb, wsTeachers, "Teachers View");
    XLSX.writeFile(wb, `Timetable_Export_${new Date().getTime()}.xlsx`);
    showToast('Excel export downloaded!', 'success');
};

// --- TEACHER LOAD DASHBOARD ---
window.renderTeacherLoadDashboard = function () {
    if (!store.lastGene) return;
    const loads = {};
    store.teachers.forEach(t => loads[t.id] = 0);
    const periods = store.meta.zero ? [-1, ...Array(store.meta.periods).keys()] : [...Array(store.meta.periods).keys()];
    store.classes.forEach(c => {
        periods.forEach(p => {
            const slot = store.lastGene[c.id]?.[p];
            if (slot && slot.teacherId) {
                if (loads[slot.teacherId] !== undefined) loads[slot.teacherId]++;
            }
        });
    });
    const sortedTeachers = [...store.teachers].sort((a, b) => (loads[b.id] / b.max) - (loads[a.id] / a.max));
    const html = `
        <div style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.5); z-index:2000; display:flex; justify-content:center; align-items:center"
             onclick="this.remove()">
            <div style="background:white; border-radius:12px; padding:25px; width:600px; max-width:90%; max-height:85vh; overflow-y:auto; box-shadow:0 10px 30px rgba(0,0,0,0.2)"
                 onclick="event.stopPropagation()">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid #eee; padding-bottom:15px">
                    <h3 style="margin:0">📊 Teacher Workload Dashboard</h3>
                    <button onclick="this.parentElement.parentElement.parentElement.remove()" style="background:none; border:none; font-size:1.5rem; cursor:pointer">&times;</button>
                </div>
                <div style="display:grid; gap:10px">
                    ${sortedTeachers.map(t => {
        const count = loads[t.id] || 0;
        const max = t.max || 6;
        const pct = Math.min(100, (count / max) * 100);
        let color = '#22c55e'; if (pct > 100) color = '#ef4444'; else if (pct > 85) color = '#f59e0b';
        return `
                        <div style="display:flex; align-items:center; gap:15px; padding:10px; border:1px solid #f1f5f9; border-radius:8px; background:#f8fafc">
                            <div style="width:120px; font-weight:bold; white-space:nowrap; overflow:hidden; text-overflow:ellipsis" title="${t.name}">${t.name}</div>
                            <div style="flex:1; height:8px; background:#e2e8f0; border-radius:4px; overflow:hidden">
                                <div style="width:${pct}%; height:100%; background:${color}"></div>
                            </div>
                            <div style="width:80px; text-align:right; font-size:0.9rem; font-family:monospace">${count} / ${max}</div>
                        </div>`;
    }).join('')}
                </div>
            </div>
        </div>`;
    document.body.insertAdjacentHTML('beforeend', html);
};

// --- HEATMAP TOGGLE ---
// --- HEATMAP TOGGLE ---
window.toggleHeatmap = function () {
    store.showHeatmap = !store.showHeatmap;
    renderTimetable(store.lastGene);
    showToast(store.showHeatmap ? '🔥 Heatmap Active' : 'Heatmap Disabled', 'info');
};

// --- SIDEBAR COMMAND CENTER ---
window.renderSidebarDashboard = function () {
    const dash = document.getElementById('sidebar-dash');
    if (!dash) return;
    const gene = store.lastGene;
    if (!gene) return;

    // 1. Utilization Metrics
    const periodsCount = store.meta.periods + (store.meta.zero ? 1 : 0);
    const totalSlots = store.classes.length * periodsCount;
    let filledSlots = 0;
    Object.values(gene).forEach(clsSlots => {
        Object.values(clsSlots).forEach(s => { if (s && s.subject) filledSlots++; });
    });
    const usagePercent = Math.round((filledSlots / totalSlots) * 100);

    // 2. Conflict Navigator
    const conflicts = [];
    const pRange = store.meta.zero ? [-1, ...Array(store.meta.periods).keys()] : [...Array(store.meta.periods).keys()];
    pRange.forEach(p => {
        const map = {};
        store.classes.forEach(c => {
            const slot = gene[c.id]?.[p];
            if (slot && slot.teacherId) {
                if (!map[slot.teacherId]) map[slot.teacherId] = [];
                map[slot.teacherId].push(c.name);
            }
        });
        Object.entries(map).forEach(([tid, names]) => {
            if (names.length > 1) {
                const t = store.teachers.find(x => x.id == tid);
                conflicts.push(`Clash: ${t?.name || 'T'} at P${p === -1 ? '0' : p + 1}`);
            }
        });
    });

    // 3. Spotlight Lists
    const isTeacherView = store.viewType === 'teacher';
    const items = isTeacherView ?
        store.teachers.filter(t => Object.values(gene).some(c => Object.values(c).some(s => s.teacherId == t.id))) :
        store.classes;

    dash.innerHTML = `
        <div class="dash-section">
            <div class="dash-section-title">📊 Utilization</div>
            <div class="dash-card">
                <div class="metric-row">
                    <span class="metric-label">Filled Slots</span>
                    <span class="metric-value">${filledSlots} / ${totalSlots}</span>
                </div>
                <div style="height:6px; background:rgba(255,255,255,0.1); border-radius:10px; overflow:hidden; margin: 8px 0">
                    <div style="width:${usagePercent}%; height:100%; background:#38bdf8; box-shadow:0 0 10px rgba(56, 189, 248, 0.4)"></div>
                </div>
                <div style="font-size:0.75rem; color:#64748b; text-align:right">${usagePercent}% Efficiency</div>
            </div>
        </div>

        <div class="dash-section">
            <div class="dash-section-title">✨ Spotlight Navigator ${isTeacherView ? '(Teachers)' : '(Classes)'}</div>
            <div class="spotlight-list" style="max-height: 250px; overflow-y: auto; padding-right: 5px;">
                ${items.map(item => {
        const isActive = isTeacherView ?
            (activeSpotlightTeacherId === String(item.id)) :
            (document.querySelector(`.print-container table tr[data-cid="${item.id}"]`)?.style.opacity === '1');

        // Note: For class view, we'll need a better check or just use a local state. 
        // For now, let's just use the function logic.

        return `
                    <div class="spotlight-item ${isActive ? 'active' : ''}" 
                         onclick="${isTeacherView ? `window.spotlightTeacher('${item.id}')` : `window.spotlightClass('${item.id}')`}">
                        <div style="display:flex; flex-direction:column; gap:2px">
                            <span style="font-weight:700">${item.name} ${item.sec || ''}</span>
                            <span style="font-size:0.65rem; opacity:0.6; text-transform:uppercase; letter-spacing:0.5px">
                                ${isTeacherView ? '🧑‍🏫 Teacher Profile' : '🏫 Class Schedule'}
                            </span>
                        </div>
                    </div>
                `}).join('')}
            </div>
            <button class="btn btn-sm btn-secondary" onclick="${isTeacherView ? "window.spotlightTeacher('')" : "window.spotlightClass('')"}" 
                    style="width:100%; margin-top:10px; font-size:0.75rem; background:rgba(255,255,255,0.05); color:#94a3b8; border:1px solid rgba(255,255,255,0.1)">
                ✕ Clear Spotlight
            </button>
        </div>

        ${conflicts.length > 0 ? `
        <div class="dash-section">
            <div class="dash-section-title">⚠️ Conflict Navigator</div>
            <div style="max-height:120px; overflow-y:auto">
                ${conflicts.map(c => `<div class="conflict-item">${c}</div>`).join('')}
            </div>
        </div>
        ` : ''}

        <div class="dash-section" style="margin-top:auto">
            <div class="dash-section-title">🖨️ Print Controls</div>
            <div class="dash-card" style="display:flex; flex-direction:column; gap:12px">
                    <div class="metric-row" style="margin-top:auto; padding-top:10px; border-top:1px solid rgba(255,255,255,0.1)">
                        <span class="metric-label">Print Mode</span>
                        <input type="checkbox" ${store.preferences.ecoPrint ? 'checked' : ''} onchange="window.toggleEcoMode()">
                    </div>
                <div style="display:flex; flex-direction:column; gap:4px">
                    <div class="metric-row" style="margin-bottom:0">
                        <span class="metric-label">Print Scale</span>
                        <span class="metric-value">${Math.round((store.preferences.printScale || 0.85) * 100)}%</span>
                    </div>
                    <input type="range" min="0.5" max="1.0" step="0.05" value="${store.preferences.printScale || 0.85}" 
                           oninput="window.updatePrintScale(this.value)" style="width:100%">
                </div>
            </div>
        </div>
    `;
};

// --- SPOTLIGHT ACTIONS ---
window.spotlightTeacher = function (teacherId) {
    activeSpotlightTeacherId = (!teacherId || activeSpotlightTeacherId === String(teacherId)) ? null : String(teacherId);
    window.renderTimetable(store.lastGene);
};

window.spotlightClass = function (classId) {
    const cid = String(classId);
    const rows = document.querySelectorAll('.print-container tbody tr');
    if (!cid) {
        rows.forEach(r => r.style.opacity = '1');
    } else {
        rows.forEach(r => {
            const rowCid = String(r.getAttribute('data-cid') || "");
            r.style.opacity = (rowCid === cid) ? '1' : '0.2';
        });
    }
    if (window.renderSidebarDashboard) window.renderSidebarDashboard();
};

// --- VIEW MANAGEMENT ---
window.toggleViewType = function (type) {
    store.viewType = type;
    if (window.saveState) window.saveState();
    window.renderTimetable(store.lastGene);
};

window.selectVersion = function (id) {
    const v = store.versions.find(x => x.id == id);
    if (v) {
        store.lastGene = v.gene;
        if (window.saveState) window.saveState();
        window.renderTimetable(store.lastGene);
    }
};

window.deleteVersion = function (id) {
    const index = store.versions.findIndex(v => v.id === id);
    if (index > -1) {
        const wasActive = store.versions[index].gene === store.lastGene;
        store.versions.splice(index, 1);
        if (wasActive && store.versions.length > 0) {
            store.lastGene = store.versions[store.versions.length - 1].gene;
            window.renderTimetable(store.lastGene);
        } else if (store.versions.length === 0) {
            const viewResult = document.getElementById('view-result');
            if (viewResult) viewResult.remove();
            if (window.nav) window.nav('generate');
        }
        if (window.saveState) window.saveState();
        showToast("Version removed", "info");
    }
};

// --- CELEBRATION EFFECTS ---
window.triggerCelebration = function (conflicts) {
    if (conflicts === 0) {
        // PERFECTION: FIREWORKS!
        setTimeout(window.fireworks, 300);
        showToast("🎉 Perfect Timetable Generated!", "success");
    } else if (conflicts <= 5) {
        // GOOD JOB: CONFETTI
        try {
            confetti({
                particleCount: 150,
                spread: 100,
                origin: { y: 0.6 },
                colors: ['#2563eb', '#10b981', '#f59e0b'],
                disableForReducedMotion: true
            });
        } catch (e) { console.warn(e); }
        showToast("✨ Great result! Just a few conflicts.", "info");
    } else {
        showToast("Timetable Generated", "info");
    }
};

window.fireworks = function () {
    try {
        var duration = 3 * 1000;
        var animationEnd = Date.now() + duration;
        var defaults = { startVelocity: 30, spread: 360, ticks: 60, zIndex: 9999 };

        var interval = setInterval(function () {
            var timeLeft = animationEnd - Date.now();

            if (timeLeft <= 0) {
                return clearInterval(interval);
            }

            var particleCount = 50 * (timeLeft / duration);
            // since particles fall down, start a bit higher than random
            confetti({ ...defaults, particleCount, origin: { x: Math.random() * 0.2 + 0.1, y: Math.random() - 0.2 } });
            confetti({ ...defaults, particleCount, origin: { x: Math.random() * 0.2 + 0.7, y: Math.random() - 0.2 } });
        }, 250);
    } catch (e) { console.warn("Fireworks failed", e); }
};
