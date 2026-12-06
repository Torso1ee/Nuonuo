# Intelligent Knowledge Memory and Review System

## 1. Project Overview

Build a personal knowledge management and long-term learning system that combines structured knowledge storage, a knowledge graph, active recall, and adaptive spaced repetition. It shall automatically schedule daily reviews according to each learner's memory performance and allow external AI tools to manage and retrieve knowledge through a REST API and Model Context Protocol (MCP) server.

The learning workflow is: Learn → Organize with AI → Store and connect knowledge → Actively recall → Review at appropriate intervals → Retain and understand knowledge.

## 2. Functional Requirements

### 2.1 Knowledge Management

- Create, edit, delete, move, search, and bookmark knowledge items.
- Support Markdown editing and rendering, including inline and display LaTeX mathematics, images, tables, code blocks, and syntax highlighting.
- Support links and backlinks between knowledge items, including typed relationships as defined in Section 2.7.
- Support tags, difficulty, importance, and source references.
- Support bulk import and export.

### 2.2 Hierarchical Directories

- Organize knowledge in a tree of nested directories without a fixed nesting-depth limit.
- Support directory creation, renaming, moving, drag-and-drop ordering, and searching across directories.
- Allow review sessions scoped to a directory (optionally including descendants), tags, or the entire library.
- Allow relationships between knowledge items in different directories; the hierarchy and knowledge network shall coexist independently.

Example:

- Mathematics
  - Calculus
    - Limits
    - Differentiation and Integration
    - Infinite Series
  - Linear Algebra
    - Matrices
    - Eigenvalues and Eigenvectors
  - Probability Theory
    - Random Variables
    - Probability Distributions
- Computer Science
  - Computer Architecture
  - Operating Systems
  - Data Structures
- English
  - Vocabulary
  - Grammar

### 2.3 Knowledge Items and Review Cards

Separate knowledge items and review cards into independent entities with a one-to-many relationship. A knowledge item represents a concept or topic; each review card represents an independently reviewable question or recall prompt.

A knowledge item may contain:

- Stable identifier, title, detailed explanation, formulas, proofs or derivations, examples, common mistakes, and notes.
- Directory, tags, importance, difficulty, and source.
- Associated review cards and graph relationships.
- A derived summary of review history, memory state, and upcoming review dates.

A review card shall contain:

- Stable identifier and parent knowledge item identifier.
- Question or recall prompt, answer, optional hints, and review type.
- Independently tracked memory state, review history, and next scheduled review date.

Provide templates for mathematical theorems, formulas, concepts, vocabulary, programming knowledge, and incorrect exercises. Support editing existing cards.

For example, one knowledge item about the hypergeometric distribution may produce separate cards for its definition, expectation, variance, applicability, and derivation. Forgetting the variance formula shall not reset the memory state of the other cards.

### 2.4 Active Recall and Review

- Question-and-answer mode: reveal the answer only after the learner attempts recall.
- Cloze deletion mode: hide selected concepts, formulas, or conclusions.
- Formula recall mode: recall mathematical expressions from their names, conditions, or uses.
- Proof and derivation mode: recall the proof of a theorem or a derivation from its assumptions.
- Incorrect exercise mode: solve previously missed problems again.
- Free recall mode: display only the title before revealing the full content.
- AI quiz mode: generate relevant questions and evaluate the learner's answers.

After revealing or evaluating an answer, allow the learner to rate recall using four grades: Again (forgotten), Hard, Good, and Easy. Record the rating and update that card's scheduling state.

### 2.5 Adaptive Spaced Repetition

Prefer an adaptive spaced-repetition algorithm such as FSRS (Free Spaced Repetition Scheduler) rather than a fixed review interval for every card.

- Track each card independently using historical recall performance, difficulty, elapsed time, forgetting frequency, and estimated retrievability.
- Support configurable target retention.
- Shorten intervals for poorly remembered cards and extend intervals for well-retained cards.
- Use importance to prioritize the daily queue where appropriate, without misrepresenting estimated recall probability.
- Persist scheduling parameters and review history so future review calculations remain reproducible.
- Keep estimated memory retention distinct from observed review performance.

### 2.6 Daily Review Scheduling

- Automatically identify cards due for review each day.
- Prioritize overdue cards and cards at risk of forgetting.
- Support daily review-count and study-time limits, and a configurable limit on new cards.
- Carry forward unfinished reviews without falsely marking them complete.
- Support exam-date planning, daily reminders, manual reviews, and targeted practice.
- Forecast upcoming daily review workloads to help prevent excessive accumulation.
- Display the next review date and progress during review sessions.

### 2.7 Knowledge Graph and Networked Learning

#### 2.7.1 Purpose

Represent knowledge as an interconnected network rather than only as a collection of isolated cards or folders. Make conceptual dependencies, derivations, applications, and cross-disciplinary connections explicit. The knowledge graph shall be a first-class feature available to both the user interface and external AI tools.

#### 2.7.2 Graph Model

- Each graph node represents a knowledge item, identified by its stable ID. Review cards remain attached to their parent item and retain independent review schedules.
- Each edge represents an explicit, stored relationship between two knowledge items. Relationships may connect items within or across directories.
- Support directed and symmetric relationship types. For directed edges, the source and target roles shall be unambiguous.
- Store relationship ID, source item ID, target item ID, relationship type, optional Markdown/LaTeX explanation, optional confidence and provenance (manual or AI-generated), and timestamps.
- Support custom relationship types in addition to the built-in types below.

| Relationship type | Meaning                                                      |
| ----------------- | ------------------------------------------------------------ |
| prerequisite_of   | The source is a prerequisite for understanding the target.   |
| derived_from      | The source is derived from the target.                       |
| generalizes       | The source generalizes the target.                           |
| special_case_of   | The source is a special case of the target.                  |
| applies_to        | The source concept, method, or theorem applies to the target. |
| example_of        | The source is an example of the target.                      |
| part_of           | The source is a component or subtopic of the target.         |
| contrasts_with    | The two items are meaningfully contrasted (symmetric).       |
| related_to        | The two items have a general conceptual relationship (symmetric). |

Treat relationships as independent of folder hierarchy. Renaming or moving an item shall not break its graph edges. Reject invalid node references and duplicate equivalent relationships; prevent self-links by default. General conceptual cycles are allowed, while prerequisite cycles shall be detected and reported.

#### 2.7.3 Knowledge Graph Interface

Provide a dedicated interactive **Knowledge Graph** page accessible from the main navigation.

- Display nodes and labeled edges with directional arrows where applicable.
- Provide global, directory-scoped, and local (selected-item neighborhood) graph views.
- Support panning, zooming, dragging nodes, automatic layout, reset-to-fit, and expand/collapse of nearby nodes or directory groups.
- Support searching for a knowledge item and centering the graph on its node.
- Filter by directory, tag, relationship type, memory state, review status, and neighborhood depth.
- Visually distinguish categories and review states using a legend; distinguish suggested relationships from confirmed ones.
- Selecting an item shall open a detail panel with its title, Markdown/LaTeX content, connected items, review cards, and review status. Users shall be able to navigate to the full item editor or start a review.
- Selecting a relationship shall display its type, direction, explanation, and provenance.
- Allow users to create, edit, and remove relationships directly from the graph or knowledge-item editor; provide confirmation for destructive changes.
- Synchronize graph updates with the main knowledge library after edits made locally or through an API.
- Support progressive loading, bounded neighborhood queries, and simplified layouts to keep large graphs responsive. Provide a list view for accessible navigation when a dense graph is difficult to use.

#### 2.7.4 AI-Assisted Relationship Discovery

- When importing or creating knowledge items, AI tools shall be able to search existing items and identify relevant connections instead of creating duplicates.
- Allow AI tools to propose relationship types, directions, and explanations, with supporting source references where available.
- Clearly distinguish AI-generated suggestions from user-confirmed relationships. Allow users to accept, edit, or reject proposals individually or in batches.
- Support retrospective relationship discovery for existing knowledge items.
- AI-derived semantic similarity alone shall not be treated as a verified mathematical or logical dependency. Core graph browsing and manual editing shall work without an AI provider.
- Do not silently overwrite confirmed relationships when new suggestions are generated.

#### 2.7.5 Graph-Based Learning and Review

- Explore prerequisite chains and recommended learning paths for a selected concept.
- Highlight poorly remembered, due, and unreviewed knowledge items, based on the independent states of their associated review cards.
- Provide a targeted review session for a selected node, its prerequisites, or its connected neighborhood (with configurable depth and relationship filters).
- Deduplicate cards within graph-based review sessions and respect normal review limits by default.
- Where prerequisites form a valid acyclic dependency, optionally order new learning by prerequisite sequence. Detect dependency cycles and return a warning instead of inventing an order.
- The graph may inform learning recommendations, but relationship changes shall not silently reset card memory states or mark cards as reviewed.

#### 2.7.6 Example Knowledge Network

The following conceptual relationships connect probability knowledge items across the directory structure.

```mermaid
flowchart TD
    C["Combinatorics"] -->|prerequisite of| H["Hypergeometric distribution"]
    B["Binomial distribution"] ---|contrasts with| H
    H -->|applies to| S["Sampling without replacement"]
    H -->|prerequisite of| V["Hypergeometric variance"]
    V -->|derived from| L["Variance of a sum"]
```

An item can be linked to several related concepts without duplicating its stored content or moving it out of its existing folder.

### 2.8 Open API and MCP Integration

Provide a documented REST API and MCP server so authorized external AI tools can read and manage the knowledge base.

General capabilities:

- List and search directories; create and update directories.
- Search, retrieve, create, edit, move, and batch-create knowledge items.
- Create, retrieve, edit, and manage review cards independently.
- Detect potentially duplicate or similar knowledge items.
- Query memory status, obtain daily review tasks, and submit review results.
- Preserve Markdown and LaTeX syntax when reading or writing content.

#### 2.8.1 Knowledge Graph MCP Tools

The following are proposed public tool names and logical input/output contracts. They shall be exposed as discoverable MCP tools with explicit, validated schemas. Existing tool naming conventions may be retained when implementing an equivalent capability.

| Tool                                 | Core inputs                                                  | Expected result                                              |
| ------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| get_knowledge_graph                  | Optional directory, tags, edge types, cursor, limits         | A bounded set of nodes and edges with pagination metadata    |
| get_knowledge_neighbors              | Item ID, depth, relationship filters, direction, limits      | Local subgraph around a selected item                        |
| list_knowledge_relationships         | Item ID or filters, cursor, limit                            | Incoming and outgoing relationships and their metadata       |
| get_knowledge_relationship           | Relationship ID                                              | Complete relationship details                                |
| create_knowledge_relationship        | Source ID, target ID, type, explanation, provenance, optional idempotency key | Created relationship or existing equivalent relationship     |
| update_knowledge_relationship        | Relationship ID, fields to update, expected version          | Updated relationship                                         |
| delete_knowledge_relationship        | Relationship ID, expected version                            | Explicit deletion result                                     |
| batch_upsert_knowledge_relationships | List of relationships, optional idempotency key              | Per-entry results and validation errors                      |
| suggest_knowledge_relationships      | Item ID or IDs, optional candidate filters                   | Candidate relationships with explanations and confidence, if available |
| review_relationship_suggestion       | Suggestion ID, accept/edit/reject decision                   | Updated suggestion state and confirmed edge, if accepted     |
| find_knowledge_paths                 | Source ID, target ID, allowed edge types, depth and result limits | Matching relationship paths                                  |
| get_prerequisite_chain               | Item ID, depth and result limits                             | Prerequisite subgraph, suggested order, and cycle warnings   |
| get_graph_review_candidates          | Item ID or graph scope, depth, filters, limit                | Deduplicated review-card candidates and due status           |

Expose equivalent graph operations through the REST API. Both interfaces shall use the same underlying domain services and validation rules.

Example MCP tool call (illustrative identifiers):

```json
{
  "source_id": "knowledge-variance-sum",
  "target_id": "knowledge-hypergeometric-variance",
  "type": "prerequisite_of",
  "explanation": "The variance formula can be derived using the variance of a sum of indicator random variables.",
  "provenance": "ai"
}
```

An external AI tool should be able to respond to a request such as: "Save the definition and variance of the hypergeometric distribution under Mathematics/Probability Theory/Probability Distributions, generate review cards, and connect them to existing knowledge about sampling without replacement and variance of sums."

The intended workflow is to locate or create the directory and knowledge items, create the review cards, search for existing related items, propose or create authorized relationships using stable item identifiers, and return the affected items and relationships.

#### 2.8.2 API Security and Reliability

- Authenticate requests and enforce separate read, write, and delete permissions, including graph operations.
- Validate all inputs and referenced identifiers on the server. Prevent dangling edges and unauthorized access.
- Support pagination, bounded graph traversal, clear error responses, and retry-safe creation or batch operations where applicable.
- Record mutation history and provenance, including whether changes were made by a user or an AI tool.
- Require explicit authorization for destructive operations. Removing an edge shall never delete either endpoint. Deleting a knowledge item shall handle incident relationships consistently without deleting unrelated items.
- Document the API, MCP tools, permission requirements, examples, and error responses.

### 2.9 Learning Analytics

Provide a dashboard showing:

- Total knowledge items and review cards.
- Today's due and completed review tasks.
- Mastery indicators and estimated memory retention.
- Daily study time and historical review trends.
- Mastery by directory and frequently forgotten cards.
- Forecast of future review workload and individual forgetting curves.
- Graph coverage, isolated knowledge items, connected-topic mastery, and weak portions of prerequisite chains.

### 2.10 Data Management

- Persist knowledge items, review cards, directories, relationships, review history, memory state, preferences, and graph suggestions.
- Support complete backup and restoration.
- Support import/export in common formats such as Markdown and JSON.
- Include stable identifiers, relationship type definitions, graph edges, provenance, and review history in full-fidelity exports. Markdown exports should retain readable cross-references and mathematical formulas.
- Validate graph references during import and report unresolved endpoints instead of creating dangling edges.
- Manage knowledge content separately from review state. Avoid dependence on any single AI model or provider.

## 3. Product Design Principles

- Keep the interface clean and minimize friction when capturing, connecting, and reviewing knowledge.
- Organize knowledge through both hierarchical directories and a semantic network.
- Use active recall rather than passive rereading as the default review workflow.
- Use adaptive spaced repetition for long-term retention.
- Integrate AI deeply while keeping core management, graph browsing, and review independent of AI services.
- Maintain a modular, extensible architecture without prescribing a particular language, framework, or database. Allow future mobile clients, multi-device synchronization, and additional AI integrations.

## 4. High-Level Architecture

```mermaid
flowchart TD
    UI["User client"]
    AI["External AI tools"]
    TP["Third-party applications"]
    UI --> API["REST API / MCP adapters"]
    AI --> API
    TP --> API
    API --> AUTH["Authentication and authorization"]
    AUTH --> SVC["Core domain services"]
    SVC --> KB["Knowledge and directories"]
    SVC --> KG["Knowledge graph"]
    SVC --> RR["Recall, scheduling and analytics"]
    KB --> DB["Persistent data layer"]
    KG --> DB
    RR --> DB
```

Core modules include knowledge management, directory management, review card management, knowledge graph and relationship management, active recall, spaced repetition, daily task scheduling, learning analytics, and data import/export. API and MCP adapters shall share one domain service layer.

The persistent data model shall distinguish knowledge items, review cards, graph relationships, review records, memory states, directories, and user settings. A specialized graph database is not required as long as the storage model supports consistent relationship queries and bounded traversal.

## 5. Knowledge Graph Acceptance Criteria

- Creating two items and a typed relationship through MCP makes that connection visible in the graph interface and in both items' relationship views.
- Creating a relationship in the UI makes it retrievable through MCP and the REST API.
- Cross-directory relationships remain intact when items are renamed or moved.
- Users can search for a node, expand its neighbors, inspect formulas, filter relationships, edit an edge, and navigate to connected content.
- Directed relationships point in the documented direction; symmetric relationships are not duplicated.
- Graph traversal supports depth and result limits and safely handles cycles.
- AI-suggested links are distinguishable from confirmed links and can be accepted, edited, or rejected.
- Removing a relationship does not remove its endpoint knowledge items or change their card review histories.
- A graph-based review session returns deduplicated cards, respects filters, and updates each card independently when reviewed.
- A backup and restore round trip preserves the graph, item contents, cards, and review history.
- Unauthorized graph mutations are rejected, and failed validation does not create dangling or duplicate edges.

## 6. Final Objective

Create a unified learning system with a personal knowledge base, interconnected knowledge graph, independently scheduled review cards, intelligent daily reviews, learning analytics, and an AI-accessible interface. The system should help learners retain previously acquired knowledge and understand the relationships between concepts instead of accumulating disconnected notes.