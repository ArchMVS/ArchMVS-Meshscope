"""One current result per experiment; preserve existing author/version records."""
import hashlib
import json
from mesh_corrections import CorrectionError


class SharedResults:
    def __init__(self,users,corrections):
        self.users,self.corrections=users,corrections
        users.shared=self;corrections.shared=self

    def ensure_schema(self,c):
        c.executescript('''CREATE TABLE IF NOT EXISTS shared_alignment_reviews (
            group_id TEXT PRIMARY KEY,status TEXT NOT NULL CHECK(status IN ('unchecked','ok','problem')),
            pair_version TEXT NOT NULL,updated_at TEXT NOT NULL,user_id INTEGER REFERENCES users(id),correction_id TEXT);
            CREATE TABLE IF NOT EXISTS meshscope_migrations (name TEXT PRIMARY KEY);
            CREATE INDEX IF NOT EXISTS shared_review_author ON shared_alignment_reviews(user_id);''')
        if c.execute("SELECT 1 FROM meshscope_migrations WHERE name='shared-results-v1'").fetchone():return
        c.execute('BEGIN IMMEDIATE')
        try:
            if not c.execute("SELECT 1 FROM meshscope_migrations WHERE name='shared-results-v1'").fetchone():
                rows=[(*tuple(r),None,None) for r in c.execute('SELECT group_id,status,pair_version,updated_at FROM alignment_reviews')]
                rows += [tuple(r) for r in c.execute('SELECT group_id,status,pair_version,updated_at,user_id,correction_id FROM user_alignment_reviews')]
                # Stable timestamp order also handles older installations with overlap.
                for row in sorted(rows,key=lambda r:(r[3],r[4] is not None,r[4] or 0)):
                    c.execute('''INSERT INTO shared_alignment_reviews VALUES(?,?,?,?,?,?)
                        ON CONFLICT(group_id) DO UPDATE SET status=excluded.status,pair_version=excluded.pair_version,
                        updated_at=excluded.updated_at,user_id=excluded.user_id,correction_id=excluded.correction_id
                        WHERE excluded.updated_at>=shared_alignment_reviews.updated_at''',row)
                c.execute("INSERT INTO meshscope_migrations VALUES('shared-results-v1')")
            c.commit()
        except Exception:
            c.rollback();raise

    def correction_heads(self,group_id=None):
        with self.users.database() as c:
            self.corrections.ensure_schema(c)
            where=' WHERE m.group_id=?' if group_id else ''
            rows=c.execute('SELECT m.id,m.user_id,m.group_id,m.source_version,m.created_at,m.statistics_json,u.display_name AS author_name FROM mesh_corrections m JOIN users u ON u.id=m.user_id'+where+' ORDER BY m.created_at,m.id',(group_id,) if group_id else ()).fetchall()
        return {r['group_id']:dict(r) for r in rows}

    def reviews(self,group_id=None):
        with self.users.database() as c:
            where=' WHERE r.group_id=?' if group_id else ''
            rows=c.execute('SELECT r.*,u.display_name AS reviewer_name FROM shared_alignment_reviews r LEFT JOIN users u ON u.id=r.user_id'+where,(group_id,) if group_id else ()).fetchall()
        records=[dict(groupId=r['group_id'],status=r['status'],pairVersion=r['pair_version'],updatedAt=r['updated_at'],
            userId=r['user_id'],reviewerName=r['reviewer_name'],correctionId=r['correction_id']) for r in rows]
        records=self.users.decorate(records)
        by_id={r['groupId']:r for r in records}
        heads=self.correction_heads(group_id)
        if heads:self.users.scan_sources()
        for gid,head in heads.items():
            group=self.users.get_groups().get(gid)
            version=self.users.pair_version(group['assets'],stat_files=True) if group else None
            record=by_id.setdefault(gid,dict(groupId=gid,status='unchecked',userId=None,reviewerName=None,pairVersion=version,currentPairVersion=version))
            verdict=record['status'] if not record.get('stale') and record.get('correctionId')==head['id'] else None
            try:
                context=self.corrections.context(gid)
                stale=not context.get('available') or context.get('sourceVersion')!=head['source_version']
            except CorrectionError:stale=True
            automatic = bool(json.loads(head["statistics_json"]).get("automaticAlignment"))
            if automatic:
                record.update(
                    status=verdict or "unchecked",
                    stale=stale,
                    correctionId=head["id"],
                    latestCorrectionId=head["id"],
                    correctionUserId=head["user_id"],
                    correctionAuthorName=head["author_name"],
                    pairVersion=version,
                    currentPairVersion=version,
                    automaticAlignment=True,
                    updatedAt=max(record.get("updatedAt") or "", head["created_at"]),
                )
                if stale:
                    record["status"] = "unchecked"
                continue
            if (
                stale and group and group["evaluation"].get("relabelled")
                and not record.get("stale") and not record.get("correctionId")
                and record["pairVersion"] == version
            ):
                # An old correction cannot hide a new verdict on the relabelled Seg.
                record.update(latestCorrectionId=head["id"], correctionUserId=head["user_id"])
                continue
            record.update(status='unchecked' if stale else 'manual',stale=stale,verdictStatus=verdict,
                correctionId=head['id'],latestCorrectionId=head['id'],correctionUserId=head['user_id'],
                correctionAuthorName=head['author_name'],pairVersion=version,currentPairVersion=version,
                updatedAt=max(record.get('updatedAt') or '',head['created_at']))
        for gid, record in by_id.items():
            group = self.users.get_groups().get(gid)
            if record.get("stale") and group and group["evaluation"].get("relabelled"):
                record["status"] = "unchecked"
        return list(by_id.values())

    def for_user(self,user_id):
        with self.users.database() as c:
            assigned=[r[0] for r in c.execute('SELECT group_id FROM label_assignments WHERE user_id=?',(user_id,))]
        return dict(reviews=self.reviews(),assignedGroupIds=assigned,scope='shared')

    def user_items(self,user_id,assigned_only=False,records=None):
        if records is None:records=self.reviews()
        # Personal history remains provenance; the current conclusion is shared.
        with self.users.database() as c:
            assigned={r[0] for r in c.execute('SELECT group_id FROM label_assignments WHERE user_id=?',(user_id,))}
            contributed={r[0] for r in c.execute('SELECT group_id FROM user_alignment_reviews WHERE user_id=? UNION SELECT group_id FROM mesh_corrections WHERE user_id=?',(user_id,user_id))}
        by_id={r['groupId']:r for r in records}
        ids=assigned if assigned_only else assigned|contributed|{r['groupId'] for r in records if r.get('userId')==user_id}
        return [dict(group=self.users.group_info(gid),assigned=gid in assigned,
            **by_id.get(gid,dict(groupId=gid,status='unchecked',updatedAt=None,stale=False))) for gid in sorted(ids)]

    def metric_overrides(self):
        heads=self.correction_heads();overrides={};pending=0
        with self.users.database() as c:
            rows=c.execute('SELECT correction_id,metrics_json,id FROM mesh_correction_evaluations ORDER BY created_at,id').fetchall()
        metrics={r['correction_id']:r for r in rows}
        for gid,head in heads.items():
            try:
                context=self.corrections.context(gid)
                if not context.get('available') or context.get('sourceVersion')!=head['source_version']:continue
            except CorrectionError:continue
            evaluation=metrics.get(head['id'])
            try:record=json.loads(evaluation['metrics_json']) if evaluation else {}
            except (ValueError,TypeError):record={}
            if not record:pending+=1
            overrides[gid]=dict(metrics=record,correctionId=head['id'])
        return overrides,dict(correctedGroups=len(overrides),pendingCorrectedMetrics=pending)

    def signature(self):
        with self.users.database() as c:
            self.corrections.ensure_schema(c)
            data=[tuple(r) for r in c.execute('SELECT id,source_version,created_at FROM mesh_corrections ORDER BY id')]
            data += [tuple(r) for r in c.execute('SELECT id,correction_id FROM mesh_correction_evaluations ORDER BY id')]
            data += [tuple(r) for r in c.execute('SELECT group_id,status,updated_at FROM shared_alignment_reviews ORDER BY group_id')]
        for gid,head in self.correction_heads().items():
            try:version=self.corrections.context(gid).get('sourceVersion')
            except CorrectionError:version=None
            data.append((gid,version))
        return hashlib.sha256(json.dumps(data).encode()).hexdigest()
